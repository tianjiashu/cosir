//! POSIX 的进程归属与清理：按首进程认成员（会话号 / 进程组号，平台另有的边界见 `SandboxMembership`），
//! HUP → TERM → KILL 分段宽限，复查到一个不剩。枚举进程、读进程身份与平台独有的边界按平台在 `macos` / `linux`，
//! 由 `mod.rs` 选成 `platform`。

use std::io;
use std::time::{Duration, Instant};

use super::platform::{all_pids, read_process_identity, SandboxMembership};
use super::ExecBoundary;

/// 宽限期分两段，每种信号只发一次：HUP 后等 `TERM_AFTER`，仍在的发 TERM，到 `GRACE` 仍在的强杀；
/// 全部退出即提前结束，不白等。不能在宽限期里反复发 TERM：收尾本身（trap 里跑的命令）也是组员，
/// 会被下一轮打断，宽限就名存实亡。
const GRACE: Duration = Duration::from_secs(1);
const TERM_AFTER: Duration = Duration::from_millis(500);
/// 强杀（KILL + 复查）最多花的时间；到点仍有成员即如实报告清理失败。机器忙时复查要多跑几轮，不能太紧；
/// 但 `GRACE + KILL_WITHIN` 必须小于后端关闭 worker 前等它自行退出的 3 秒（`worker_client.py`），否则清理
/// 做到一半 worker 就被杀，残留成了孤儿。
const KILL_WITHIN: Duration = Duration::from_secs(1);
const POLL: Duration = Duration::from_millis(20);

#[derive(Debug)]
enum Membership {
    Session,
    ProcessGroup,
    /// 沙箱另建的边界（Linux 是 bwrap 的 PID namespace；macOS 没有，这个变体取不到值）。
    Sandbox(SandboxMembership),
}

pub struct Containment {
    /// 首进程 PID，也就是组号（执行模式）或会话号（会话模式）。
    leader: libc::pid_t,
    membership: Membership,
}

impl Containment {
    /// 会话模式：以刚启动的 shell 为会话首进程（portable-pty 在启动前 `setsid`）。
    pub fn for_session(child: &dyn portable_pty::Child) -> anyhow::Result<Self> {
        let pid = child
            .process_id()
            .ok_or_else(|| anyhow::anyhow!("terminal shell pid unavailable"))?;
        Self::from_leader(pid, Membership::Session)
    }

    /// 执行模式：拉起的子进程是进程组组长（启动时 `process_group(0)`），按沙箱层声明的边界认成员。
    pub fn for_exec(child: &std::process::Child, boundary: ExecBoundary) -> anyhow::Result<Self> {
        let membership = match SandboxMembership::for_exec(boundary) {
            Some(sandbox) => Membership::Sandbox(sandbox),
            None => Membership::ProcessGroup,
        };
        Self::from_leader(child.id(), membership)
    }

    fn from_leader(pid: u32, membership: Membership) -> anyhow::Result<Self> {
        let leader = pid
            .try_into()
            .map_err(|_| anyhow::anyhow!("leader pid out of range"))?;
        Ok(Self { leader, membership })
    }

    /// 结束全部成员（首进程还活着时也包括它），不回收首进程；返回时成员已全部结束，做不到（强杀后仍有
    /// 残留、或枚举不了进程而无从确认）就报错。命令或会话的每条结束路径都走这里：正常结束时清理它留下的进程，取消、超时与关闭时连首进程
    /// 一起结束。
    pub fn terminate(&mut self) -> anyhow::Result<()> {
        let started = Instant::now();
        // 交互 shell 忽略 SIGTERM、只认 SIGHUP（终端挂断，shell 会转发给作业）：先发 HUP 才能让
        // shell 立即退出；TERM 留给忽略 HUP 的进程（nohup 起的）。同时发会让只处理 HUP 的
        // shell 被 TERM 的默认动作直接结束、来不及收尾。
        let stages = [(Duration::ZERO, libc::SIGHUP), (TERM_AFTER, libc::SIGTERM)];
        let mut next = 0;
        loop {
            let members = self.live_members()?;
            if members.is_empty() {
                return Ok(());
            }
            if started.elapsed() >= GRACE {
                return self.kill_all();
            }
            if next < stages.len() && started.elapsed() >= stages[next].0 {
                Self::signal_each(&members, stages[next].1);
                next += 1;
            }
            std::thread::sleep(POLL);
        }
    }

    /// 宽限到点仍在的成员：KILL 并复查到空。
    ///
    /// 枚举与发信号之间新 fork 的进程会漏网，所以不能「枚举一遍、KILL 一遍」就算完，要复查到一个不剩。
    /// 按进程组发：一次覆盖组里此刻的全部进程，包括刚 fork 出来、还没被枚举到的；进程组不跨会话，不会
    /// 波及会话外的进程。命名空间归属下 init 也是成员，它所在的组被 KILL，整个命名空间随之结束。
    /// macOS 的 killpg 不是原子的（组员正在退出时还会报 EPERM），所以不看它的返回值，成败只看复查。
    fn kill_all(&mut self) -> anyhow::Result<()> {
        let deadline = Instant::now() + KILL_WITHIN;
        loop {
            let members = self.live_members()?;
            if members.is_empty() {
                return Ok(());
            }
            if Instant::now() >= deadline {
                anyhow::bail!("{} contained processes survived SIGKILL", members.len());
            }
            Self::signal_groups(&members, libc::SIGKILL);
            std::thread::sleep(POLL);
        }
    }

    /// 仍活着的成员（不含僵尸）。首进程未回收，号码不会被复用（见模块说明）。
    fn live_members(&mut self) -> anyhow::Result<Vec<ProcessIdentity>> {
        if let Membership::Sandbox(sandbox) = &mut self.membership {
            sandbox.identify(self.leader);
        }
        self.members_of(all_pids())
    }

    /// 枚举失败如实报错：当成「没有成员」会让清理当场报成功，残留的进程就成了没人知道的孤儿。
    /// 单个进程读不到身份（枚举之后刚退出）不算失败，跳过即可。
    fn members_of(
        &self,
        pids: io::Result<Vec<libc::pid_t>>,
    ) -> anyhow::Result<Vec<ProcessIdentity>> {
        let pids = pids.map_err(|error| anyhow::anyhow!("cannot enumerate processes: {error}"))?;
        Ok(pids
            .into_iter()
            .filter_map(|pid| read_process_identity(pid).ok().flatten())
            .filter(|identity| !identity.zombie && self.contains(identity))
            .collect())
    }

    fn contains(&self, identity: &ProcessIdentity) -> bool {
        match &self.membership {
            Membership::Session => identity.session == self.leader,
            Membership::ProcessGroup => identity.group == self.leader,
            Membership::Sandbox(sandbox) => sandbox.contains(identity, self.leader),
        }
    }

    /// 宽限期的信号逐个发：此时只是请它们自己收尾，不必追新 fork 的进程（到点由 `kill_all` 兜住）。
    /// 发送失败（进程刚退出、无权限）不计：成败只看最后复查。
    fn signal_each(members: &[ProcessIdentity], signal: libc::c_int) {
        for member in members {
            unsafe { libc::kill(member.pid, signal) };
        }
    }

    fn signal_groups(members: &[ProcessIdentity], signal: libc::c_int) {
        let mut groups: Vec<libc::pid_t> = members.iter().map(|member| member.group).collect();
        groups.sort_unstable();
        groups.dedup();
        for group in groups {
            unsafe { libc::killpg(group, signal) };
        }
    }
}

/// 一个进程的归属身份，由平台文件（`macos` / `linux`）读出。
#[derive(Clone, Copy, Debug)]
pub(super) struct ProcessIdentity {
    pub(super) pid: libc::pid_t,
    pub(super) group: libc::pid_t,
    pub(super) session: libc::pid_t,
    pub(super) zombie: bool,
}

#[cfg(test)]
mod tests {
    use super::{Containment, ExecBoundary, GRACE, KILL_WITHIN, TERM_AFTER};
    use portable_pty::{native_pty_system, CommandBuilder, PtySize};
    use std::io::Read;
    use std::process::Command;
    use std::time::{Duration, Instant};

    fn alive(pid: libc::pid_t) -> bool {
        unsafe { libc::kill(pid, 0) == 0 }
    }

    fn wait_until_gone(pid: libc::pid_t) -> bool {
        let deadline = Instant::now() + Duration::from_secs(3);
        while Instant::now() < deadline {
            if !alive(pid) {
                return true;
            }
            std::thread::sleep(Duration::from_millis(20));
        }
        false
    }

    /// shell 自己退出后，它留下的忽略 HUP 的进程仍被清理；会话外的进程不受影响。普通 `&` 进程
    /// 与非交互 shell 同在前台进程组，会被 shell 退出时内核的 SIGHUP 顺带结束，测不出清理；先等
    /// 0.3 秒再退出，让 nohup 来得及忽略 HUP。
    #[test]
    fn terminate_reaps_session_members_after_the_shell_exits() {
        let mut outsider = Command::new("sleep")
            .arg("30")
            .spawn()
            .expect("spawn outsider");
        let pair = native_pty_system()
            .openpty(PtySize::default())
            .expect("open pty");
        let mut command = CommandBuilder::new("/bin/sh");
        command.args([
            "-c",
            "nohup sleep 30 >/dev/null 2>&1 & a=$!; (trap '' HUP; exec sleep 30) & b=$!; \
             sleep 0.3; echo \"PIDS $a $b\"",
        ]);
        let mut child = pair.slave.spawn_command(command).expect("spawn shell");
        let mut containment = Containment::for_session(child.as_ref()).expect("containment");
        drop(pair.slave);

        let mut reader = pair.master.try_clone_reader().expect("reader");
        let mut output = String::new();
        let mut buffer = [0u8; 256];
        while !output.contains('\n') || !output.contains("PIDS") {
            let read = reader.read(&mut buffer).expect("read pty");
            assert!(read > 0, "shell closed before reporting pids: {output:?}");
            output.push_str(&String::from_utf8_lossy(&buffer[..read]));
        }
        let pids: Vec<libc::pid_t> = output
            .split("PIDS")
            .nth(1)
            .unwrap()
            .split_whitespace()
            .take(2)
            .map(|value| value.parse().expect("pid"))
            .collect();
        // 只观察不回收：清理期间 shell 以僵尸身份占着会话号，回收在清理之后。
        let pid = child.process_id().expect("shell pid");
        crate::process::exit_watch::wait_exit(pid).expect("shell exits by itself");
        std::thread::sleep(Duration::from_millis(200));
        assert!(
            pids.iter().all(|pid| alive(*pid)),
            "jobs must outlive the shell"
        );

        containment.terminate().expect("terminate");
        child.wait().expect("reap shell");

        for pid in pids {
            assert!(wait_until_gone(pid), "session member {pid} survived");
        }
        assert!(alive(outsider.id() as libc::pid_t), "outsider must survive");
        let _ = outsider.kill();
        let _ = outsider.wait();
    }

    /// 在新进程组里跑一段 sh，等它装好 trap（打印 ready）再交给归属清理。
    fn spawn_group(script: &str) -> (std::process::Child, Containment) {
        use std::os::unix::process::CommandExt;
        let mut child = Command::new("/bin/sh")
            .args(["-c", script])
            .stdout(std::process::Stdio::piped())
            .process_group(0)
            .spawn()
            .expect("spawn");
        let mut ready = [0u8; 6];
        child
            .stdout
            .as_mut()
            .unwrap()
            .read_exact(&mut ready)
            .expect("ready");
        let containment =
            Containment::for_exec(&child, ExecBoundary::ProcessGroup).expect("containment");
        (child, containment)
    }

    fn marker(name: &str) -> std::path::PathBuf {
        let path = std::env::temp_dir().join(format!("cosir-{name}-{}", std::process::id()));
        let _ = std::fs::remove_file(&path);
        path
    }

    /// 宽限期里收尾要跑子进程（这里是 sleep 0.2）：只发一次的信号不会把收尾本身打断。
    /// 只处理 HUP 的命令在 HUP 段收尾，忽略 HUP、处理 TERM 的命令在 TERM 段收尾。
    #[test]
    fn each_stage_leaves_room_for_cleanup() {
        for (name, traps) in [
            ("hup", "trap 'sleep 0.2; echo done > {m}; exit 0' HUP"),
            (
                "term",
                "trap '' HUP; trap 'sleep 0.2; echo done > {m}; exit 0' TERM",
            ),
        ] {
            let path = marker(name);
            let traps = traps.replace("{m}", &path.display().to_string());
            let (mut child, mut containment) = spawn_group(&format!(
                "{traps}; echo ready; while :; do sleep 0.05; done"
            ));
            containment.terminate().expect("terminate");
            child.wait().expect("reap");
            assert_eq!(
                std::fs::read_to_string(&path).ok().as_deref(),
                Some("done\n"),
                "{name} cleanup was cut short"
            );
            let _ = std::fs::remove_file(path);
        }
    }

    /// 枚举不了进程时清理报错，不能当成「没有成员」报成功。
    #[test]
    fn enumeration_failure_is_not_success() {
        let (mut child, containment) = spawn_group("echo ready; exit 0");
        child.wait().expect("reap");
        let error = containment
            .members_of(Err(std::io::Error::from_raw_os_error(libc::EPERM)))
            .expect_err("enumeration failure must surface");
        assert!(
            error.to_string().contains("cannot enumerate processes"),
            "{error}"
        );
    }

    /// 两种信号都忽略的进程在宽限期满时被 KILL；没有存活成员时立即返回。
    #[test]
    fn stubborn_members_are_killed_when_the_grace_runs_out() {
        let (mut child, mut containment) =
            spawn_group("trap '' HUP TERM; echo ready; while :; do sleep 0.05; done");
        let started = Instant::now();
        containment.terminate().expect("terminate");
        let elapsed = started.elapsed();
        child.wait().expect("reap");
        // 下限是宽限本身；上限是契约给强杀的时间（`KILL_WITHIN`），机器忙时复查本就要多跑几轮。
        assert!(
            elapsed >= GRACE && elapsed < GRACE + KILL_WITHIN,
            "{elapsed:?}"
        );

        let started = Instant::now();
        containment.terminate().expect("terminate again");
        // 语义上限：空组不进入宽限期，远不到第一次升级信号的时刻；不写死几轮轮询的墙钟值。
        assert!(
            started.elapsed() < TERM_AFTER,
            "an empty group must not wait"
        );
    }

    /// 忽略信号、不停 fork 的命令：枚举与发 KILL 之间新生的进程不能漏网，返回成功时组里一个都不剩。
    /// 另有一只「跳号」进程（fork 后父进程立刻退出，PID 一直在变）。
    /// 竞争是概率性的，跑几轮。每个进程都有寿命上限：清理失败时漏网的进程几秒后自己退出，不留在机器上。
    #[test]
    fn forking_members_cannot_outrun_the_kill() {
        let hopper = "python3 -c 'import os, time\nend = time.time() + 5\nwhile time.time() < end:\n    if os.fork(): os._exit(0)' &";
        for round in 0..5 {
            let (mut child, mut containment) = spawn_group(&format!(
                "trap '' HUP TERM; {hopper} echo ready; i=0; while [ $i -lt 3000 ]; do sleep 3 & i=$((i+1)); done"
            ));
            containment.terminate().expect("terminate");
            child.wait().expect("reap");
            let survivors = containment.live_members().expect("enumerate");
            assert!(
                survivors.is_empty(),
                "round {round}: {} survived",
                survivors.len()
            );
        }
    }
}
