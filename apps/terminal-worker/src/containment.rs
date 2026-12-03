//! 用户命令进程的归属与清理：worker 结束一条命令或一个会话时，按这里的规则找出它启动过的全部
//! 进程并结束它们。两种模式各一条归属规则，清理顺序只有一份。
//!
//! - 执行模式：命令进程落在哪里由沙箱层声明（`ExecBoundary`，见 `sandbox::command`）。
//!   - 命令就是拉起的子进程（不进沙箱、macOS `sandbox-exec` 原地 exec）：认它的**进程组**。命令以新
//!     进程组启动，非交互 shell 没有作业控制，`&`、`nohup` 起的进程都留在组里。
//!   - Linux 沙箱：拉起的是 bwrap 外壳，命令在它新建的 **PID namespace** 里（`--new-session` 让命令
//!     另起会话，进程组、会话都认不到它）：认这个命名空间。宽限信号不能发给外壳——外壳一死，
//!     `--die-with-parent` 让命名空间的 init 被 SIGKILL，内核随之杀光命名空间，命令的 trap 来不及
//!     执行。init 自己会忽略祖先命名空间发来的 HUP/TERM，只有 KILL 能结束它，结束它即结束整个命名空间。
//! - 会话模式：与 shell **同一个会话**。PTY 启动时 shell 经 `setsid` 成为会话首进程，作业控制分出
//!   的后台组、`nohup` 都留在会话里。不用另外两种看似可行的判断：
//!   - 从 shell 往下找子孙：shell 先退出时后台进程已被收养，一个都找不到。
//!   - 控制终端是本 PTY：会话首进程退出时内核把控制终端从会话上摘掉（macOS `ps` 显示 `??`、
//!     Linux `tty_nr` 归零），shell 自己退出后残留同样找不到；会话号则一直保留到最后一个成员退出。
//!
//! 组号、会话号就是首进程的 PID，按号认成员的前提是这个 PID 在清理结束前不被复用：首进程
//! 退出后只被观察、不被回收（`exit_watch`），以僵尸身份占着 PID，各运行时清理完才回收。所以这里
//! 不记启动时间、也不在启动时读首进程身份——极快结束的命令在那一刻已是僵尸，macOS 读不到它。
//! 首进程的组长 / 会话首进程身份由启动保证（`process_group(0)`、portable-pty 的 `setsid`，失败则
//! 启动失败），不再复查。
//!
//! Linux 沙箱命令的两处差异来自 bwrap 自身、本模块管不到：命令（命名空间里的初始进程）一退出，外壳随即
//! 退出、init 被 SIGKILL，留下的后台进程没有宽限；被信号结束时外壳把它报成退出码 `128+n`。
//!
//! 进程组归属下主动脱组/守护化不在本模块范围内，macOS 不承诺回收主动脱组进程。Windows 两种模式都用 Job Object
//! （`KILL_ON_JOB_CLOSE`），挂入后的子孙都在作业里，结束作业即可；挂入发生在启动之后，其间的
//! 短竞态接受。
//!
//! 本模块只结束成员、不回收首进程：回收（`wait`）与退出状态归各自的运行时，且必须在本模块的
//! `terminate` 之后。

#[cfg(unix)]
use std::io;
#[cfg(unix)]
use std::time::{Duration, Instant};

/// 宽限期分两段，每种信号只发一次：HUP 后等 `TERM_AFTER`，仍在的发 TERM，到 `GRACE` 仍在的强杀；
/// 全部退出即提前结束，不白等。不能在宽限期里反复发 TERM：收尾本身（trap 里跑的命令）也是组员，
/// 会被下一轮打断，宽限就名存实亡。
#[cfg(unix)]
const GRACE: Duration = Duration::from_secs(1);
#[cfg(unix)]
const TERM_AFTER: Duration = Duration::from_millis(500);
/// 强杀（KILL + 复查）最多花的时间；到点仍有成员即如实报告清理失败。机器忙时复查要多跑几轮，不能太紧；
/// 但 `GRACE + KILL_WITHIN` 必须小于后端关闭 worker 前等它自行退出的 3 秒（`worker_client.py`），否则清理
/// 做到一半 worker 就被杀，残留成了孤儿。
#[cfg(unix)]
const KILL_WITHIN: Duration = Duration::from_secs(1);
#[cfg(unix)]
const POLL: Duration = Duration::from_millis(20);

/// 执行模式命令的进程落在哪里：沙箱层按它怎么启动命令声明，本模块按它认成员（见模块说明）。
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum ExecBoundary {
    /// 拉起的子进程就是命令：认它的进程组。
    ProcessGroup,
    /// 拉起的是 bwrap 外壳，命令在它新建的 PID namespace 里：认这个命名空间。
    #[cfg(target_os = "linux")]
    PidNamespace,
}

#[cfg(unix)]
#[derive(Debug)]
enum Membership {
    Session,
    ProcessGroup,
    /// 命名空间在外壳 clone 出 init 之后才认得出来；认出之前按外壳的进程组算（此时命令还没启动，
    /// 结束外壳就是结束命令），认出后缓存，不再变。
    #[cfg(target_os = "linux")]
    PidNamespace(Option<PidNamespace>),
}

#[cfg(unix)]
pub struct Containment {
    /// 首进程 PID，也就是组号（执行模式）或会话号（会话模式）。
    leader: libc::pid_t,
    membership: Membership,
}

#[cfg(windows)]
pub struct Containment {
    job: Option<WindowsJob>,
}

#[cfg(not(any(unix, windows)))]
pub struct Containment;

impl Containment {
    /// 会话模式：以刚启动的 shell 为会话首进程（portable-pty 在启动前 `setsid`）。
    pub fn for_session(child: &dyn portable_pty::Child) -> anyhow::Result<Self> {
        #[cfg(unix)]
        {
            let pid = child
                .process_id()
                .ok_or_else(|| anyhow::anyhow!("terminal shell pid unavailable"))?;
            Self::from_leader(pid, Membership::Session)
        }

        #[cfg(windows)]
        {
            let handle = child
                .as_raw_handle()
                .ok_or_else(|| anyhow::anyhow!("terminal shell handle unavailable"))?;
            Ok(Self {
                job: Some(WindowsJob::assign(handle)?),
            })
        }

        #[cfg(not(any(unix, windows)))]
        {
            let _ = child;
            Ok(Self)
        }
    }

    /// 执行模式：拉起的子进程是进程组组长（启动时 `process_group(0)`），按沙箱层声明的边界认成员。
    pub fn for_exec(child: &std::process::Child, boundary: ExecBoundary) -> anyhow::Result<Self> {
        #[cfg(unix)]
        {
            let membership = match boundary {
                ExecBoundary::ProcessGroup => Membership::ProcessGroup,
                #[cfg(target_os = "linux")]
                ExecBoundary::PidNamespace => Membership::PidNamespace(None),
            };
            Self::from_leader(child.id(), membership)
        }

        #[cfg(windows)]
        {
            use std::os::windows::io::AsRawHandle;
            let _ = boundary;
            Ok(Self {
                job: Some(WindowsJob::assign(child.as_raw_handle())?),
            })
        }

        #[cfg(not(any(unix, windows)))]
        {
            let _ = (child, boundary);
            Ok(Self)
        }
    }

    #[cfg(unix)]
    fn from_leader(pid: u32, membership: Membership) -> anyhow::Result<Self> {
        let leader = pid
            .try_into()
            .map_err(|_| anyhow::anyhow!("leader pid out of range"))?;
        Ok(Self { leader, membership })
    }

    /// 结束全部成员（首进程还活着时也包括它），不回收首进程；返回时成员已全部结束，做不到就报错并带上
    /// 残留个数。命令或会话的每条结束路径都走这里：正常结束时清理它留下的进程，取消、超时与关闭时连首进程
    /// 一起结束。
    pub fn terminate(&mut self) -> anyhow::Result<()> {
        #[cfg(unix)]
        {
            let started = Instant::now();
            // 交互 shell 忽略 SIGTERM、只认 SIGHUP（终端挂断，shell 会转发给作业）：先发 HUP 才能让
            // shell 立即退出；TERM 留给忽略 HUP 的进程（nohup 起的）。同时发会让只处理 HUP 的
            // shell 被 TERM 的默认动作直接结束、来不及收尾。
            let stages = [(Duration::ZERO, libc::SIGHUP), (TERM_AFTER, libc::SIGTERM)];
            let mut next = 0;
            loop {
                let members = self.live_members();
                if members.is_empty() {
                    return Ok(());
                }
                if started.elapsed() >= GRACE {
                    return self.kill_all();
                }
                if next < stages.len() && started.elapsed() >= stages[next].0 {
                    signal_each(&members, stages[next].1);
                    next += 1;
                }
                std::thread::sleep(POLL);
            }
        }

        #[cfg(windows)]
        {
            match self.job.take() {
                Some(mut job) => job.terminate().map_err(Into::into),
                None => Ok(()),
            }
        }

        #[cfg(not(any(unix, windows)))]
        {
            Ok(())
        }
    }

    /// 宽限到点仍在的成员：KILL 并复查到空。
    ///
    /// 枚举与发信号之间新 fork 的进程会漏网，所以不能「枚举一遍、KILL 一遍」就算完，要复查到一个不剩。
    /// 按进程组发：一次覆盖组里此刻的全部进程，包括刚 fork 出来、还没被枚举到的；进程组不跨会话，不会
    /// 波及会话外的进程。命名空间归属下 init 也是成员，它所在的组被 KILL，整个命名空间随之结束。
    /// macOS 的 killpg 不是原子的（组员正在退出时还会报 EPERM），所以不看它的返回值，成败只看复查。
    #[cfg(unix)]
    fn kill_all(&mut self) -> anyhow::Result<()> {
        let deadline = Instant::now() + KILL_WITHIN;
        loop {
            let members = self.live_members();
            if members.is_empty() {
                return Ok(());
            }
            if Instant::now() >= deadline {
                anyhow::bail!("{} contained processes survived SIGKILL", members.len());
            }
            signal_groups(&members, libc::SIGKILL);
            std::thread::sleep(POLL);
        }
    }

    /// 仍活着的成员（不含僵尸）。首进程未回收，号码不会被复用（见模块说明）。
    #[cfg(unix)]
    fn live_members(&mut self) -> Vec<ProcessIdentity> {
        #[cfg(target_os = "linux")]
        if let Membership::PidNamespace(namespace @ None) = &mut self.membership {
            *namespace = PidNamespace::created_by(self.leader);
        }
        all_pids()
            .into_iter()
            .filter_map(|pid| read_process_identity(pid).ok().flatten())
            .filter(|identity| !identity.zombie && self.contains(identity))
            .collect()
    }

    #[cfg(unix)]
    fn contains(&self, identity: &ProcessIdentity) -> bool {
        match &self.membership {
            Membership::Session => identity.session == self.leader,
            Membership::ProcessGroup => identity.group == self.leader,
            #[cfg(target_os = "linux")]
            Membership::PidNamespace(Some(namespace)) => namespace.contains(identity.pid),
            #[cfg(target_os = "linux")]
            Membership::PidNamespace(None) => identity.group == self.leader,
        }
    }
}

#[cfg(unix)]
#[derive(Clone, Copy, Debug)]
struct ProcessIdentity {
    pid: libc::pid_t,
    group: libc::pid_t,
    session: libc::pid_t,
    zombie: bool,
}

/// 宽限期的信号逐个发：此时只是请它们自己收尾，不必追新 fork 的进程（到点由 `kill_all` 兜住）。
/// 发送失败（进程刚退出、无权限）不计：成败只看最后复查。
#[cfg(unix)]
fn signal_each(members: &[ProcessIdentity], signal: libc::c_int) {
    for member in members {
        unsafe { libc::kill(member.pid, signal) };
    }
}

#[cfg(unix)]
fn signal_groups(members: &[ProcessIdentity], signal: libc::c_int) {
    let mut groups: Vec<libc::pid_t> = members.iter().map(|member| member.group).collect();
    groups.sort_unstable();
    groups.dedup();
    for group in groups {
        unsafe { libc::killpg(group, signal) };
    }
}

#[cfg(target_os = "macos")]
fn all_pids() -> Vec<libc::pid_t> {
    // 两次调用之间可能新增进程：按返回的个数留足余量，装满了就加倍重取。
    let mut capacity = 1024;
    loop {
        let mut pids = vec![0 as libc::pid_t; capacity];
        let count = unsafe {
            libc::proc_listallpids(
                pids.as_mut_ptr().cast(),
                (pids.len() * std::mem::size_of::<libc::pid_t>()) as libc::c_int,
            )
        };
        if count <= 0 {
            return Vec::new();
        }
        let count = count as usize;
        if count < pids.len() {
            pids.truncate(count);
            return pids.into_iter().filter(|pid| *pid > 0).collect();
        }
        capacity *= 2;
    }
}

#[cfg(target_os = "macos")]
fn read_process_identity(pid: libc::pid_t) -> io::Result<Option<ProcessIdentity>> {
    let mut info = unsafe { std::mem::zeroed::<libc::proc_bsdinfo>() };
    let size = unsafe {
        libc::proc_pidinfo(
            pid,
            libc::PROC_PIDTBSDINFO,
            0,
            (&mut info as *mut libc::proc_bsdinfo).cast(),
            std::mem::size_of::<libc::proc_bsdinfo>() as libc::c_int,
        )
    };
    if size <= 0 {
        return Ok(None);
    }
    let session = unsafe { libc::getsid(pid) };
    if session <= 0 {
        return Ok(None);
    }
    Ok(Some(ProcessIdentity {
        pid,
        group: info.pbi_pgid as libc::pid_t,
        session,
        zombie: info.pbi_status == libc::SZOMB,
    }))
}

#[cfg(target_os = "linux")]
fn all_pids() -> Vec<libc::pid_t> {
    std::fs::read_dir("/proc")
        .map(|entries| {
            entries
                .filter_map(|entry| entry.ok()?.file_name().to_str()?.parse().ok())
                .collect()
        })
        .unwrap_or_default()
}

#[cfg(target_os = "linux")]
fn read_process_identity(pid: libc::pid_t) -> io::Result<Option<ProcessIdentity>> {
    let Some(stat) = ProcStat::read(pid)? else {
        return Ok(None);
    };
    Ok(Some(ProcessIdentity {
        pid,
        group: stat.group,
        session: stat.session,
        zombie: stat.zombie,
    }))
}

/// `/proc/<pid>/stat` 里本模块用到的字段。号码是 worker 所在 PID namespace 里的号（`/proc` 按挂载它的
/// 命名空间翻译），沙箱命名空间里的进程也能按这些号发信号。
#[cfg(target_os = "linux")]
struct ProcStat {
    parent: libc::pid_t,
    group: libc::pid_t,
    session: libc::pid_t,
    zombie: bool,
}

#[cfg(target_os = "linux")]
impl ProcStat {
    fn read(pid: libc::pid_t) -> io::Result<Option<Self>> {
        let contents = match std::fs::read_to_string(format!("/proc/{pid}/stat")) {
            Ok(contents) => contents,
            Err(error) if error.kind() == io::ErrorKind::NotFound => return Ok(None),
            Err(error) => return Err(error),
        };
        // 进程名可能含空格与括号：以最后一个 `)` 为界，之后的字段才按空白切分。
        let invalid = || io::Error::new(io::ErrorKind::InvalidData, "invalid /proc stat");
        let closing = contents.rfind(')').ok_or_else(invalid)?;
        let fields: Vec<&str> = contents[closing + 1..].split_whitespace().collect();
        if fields.len() < 4 {
            return Err(invalid());
        }
        let number = |index: usize| fields[index].parse().map_err(|_| invalid());
        Ok(Some(Self {
            parent: number(1)?,
            group: number(2)?,
            session: number(3)?,
            zombie: fields[0] == "Z",
        }))
    }
}

/// bwrap 外壳新建的 PID namespace，以 `/proc/<pid>/ns/pid` 的链接（内核里命名空间的身份）认。
///
/// 不按进程组或会话认：命令在命名空间里 `setsid` 另起会话，之后还能再脱离；命名空间是它出不去的边界。
/// 读别的进程的命名空间链接需要对它有 ptrace 读权限：沙箱进程与 worker 同一用户，worker 又在它们的
/// user namespace 之外（创建方一侧），读得到。
#[cfg(target_os = "linux")]
#[derive(Debug)]
struct PidNamespace {
    link: std::path::PathBuf,
}

#[cfg(target_os = "linux")]
impl PidNamespace {
    /// 外壳 `shell` 的子进程里落在别的 PID namespace 的那个是命名空间的 init（bwrap 只 clone 这一个）；
    /// 还没 clone 出来时为 `None`。
    fn created_by(shell: libc::pid_t) -> Option<Self> {
        let own = std::fs::read_link("/proc/self/ns/pid").ok()?;
        all_pids()
            .into_iter()
            .filter(|pid| matches!(ProcStat::read(*pid), Ok(Some(stat)) if stat.parent == shell))
            .find_map(|pid| {
                let link = Self::link_of(pid)?;
                (link != own).then_some(Self { link })
            })
    }

    fn contains(&self, pid: libc::pid_t) -> bool {
        Self::link_of(pid).is_some_and(|link| link == self.link)
    }

    fn link_of(pid: libc::pid_t) -> Option<std::path::PathBuf> {
        std::fs::read_link(format!("/proc/{pid}/ns/pid")).ok()
    }
}

// 其他 Unix 没有枚举进程的接口：看不到成员，`terminate` 当场返回；它们不是发布平台，不为它们兜底。
#[cfg(all(unix, not(any(target_os = "linux", target_os = "macos"))))]
fn all_pids() -> Vec<libc::pid_t> {
    Vec::new()
}

#[cfg(all(unix, not(any(target_os = "linux", target_os = "macos"))))]
fn read_process_identity(pid: libc::pid_t) -> io::Result<Option<ProcessIdentity>> {
    let group = unsafe { libc::getpgid(pid) };
    let session = unsafe { libc::getsid(pid) };
    if group <= 0 || session <= 0 {
        return Ok(None);
    }
    Ok(Some(ProcessIdentity {
        pid,
        group,
        session,
        zombie: false,
    }))
}

#[cfg(windows)]
struct WindowsJob(windows_sys::Win32::Foundation::HANDLE);

#[cfg(windows)]
unsafe impl Send for WindowsJob {}

#[cfg(windows)]
unsafe impl Sync for WindowsJob {}

#[cfg(windows)]
impl WindowsJob {
    fn assign(process: windows_sys::Win32::Foundation::HANDLE) -> anyhow::Result<Self> {
        use std::ptr::null;
        use windows_sys::Win32::System::JobObjects::{
            AssignProcessToJobObject, CreateJobObjectW, JobObjectExtendedLimitInformation,
            SetInformationJobObject, JOBOBJECT_BASIC_LIMIT_INFORMATION,
            JOBOBJECT_EXTENDED_LIMIT_INFORMATION, JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE,
        };

        let handle = unsafe { CreateJobObjectW(null(), null()) };
        if handle.is_null() {
            anyhow::bail!("failed to create terminal worker job object")
        }
        let job = WindowsJob(handle);
        let mut limits = JOBOBJECT_EXTENDED_LIMIT_INFORMATION {
            BasicLimitInformation: JOBOBJECT_BASIC_LIMIT_INFORMATION {
                LimitFlags: JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE,
                ..unsafe { std::mem::zeroed() }
            },
            ..unsafe { std::mem::zeroed() }
        };
        let configured = unsafe {
            SetInformationJobObject(
                handle,
                JobObjectExtendedLimitInformation,
                &mut limits as *mut _ as *mut _,
                std::mem::size_of::<JOBOBJECT_EXTENDED_LIMIT_INFORMATION>() as u32,
            )
        } != 0;
        let assigned = configured && unsafe { AssignProcessToJobObject(job.0, process) != 0 };
        if !assigned {
            anyhow::bail!("failed to assign process to terminal worker job object")
        }
        Ok(job)
    }

    fn terminate(&mut self) -> std::io::Result<()> {
        use windows_sys::Win32::System::JobObjects::TerminateJobObject;

        if unsafe { TerminateJobObject(self.0, 1) } == 0 {
            Err(std::io::Error::last_os_error())
        } else {
            Ok(())
        }
    }
}

#[cfg(windows)]
impl Drop for WindowsJob {
    fn drop(&mut self) {
        unsafe { windows_sys::Win32::Foundation::CloseHandle(self.0) };
    }
}

#[cfg(all(test, any(target_os = "macos", target_os = "linux")))]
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
        crate::exit_watch::wait_exit(pid).expect("shell exits by itself");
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
            let survivors = containment.live_members();
            assert!(
                survivors.is_empty(),
                "round {round}: {} survived",
                survivors.len()
            );
        }
    }
}
