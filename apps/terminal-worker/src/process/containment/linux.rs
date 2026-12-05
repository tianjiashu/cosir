//! Linux 的进程枚举与身份（读 `/proc`），以及 bwrap 沙箱命令的 PID namespace 归属。

use std::io;

use super::posix::ProcessIdentity;
use super::ExecBoundary;

pub(super) fn all_pids() -> io::Result<Vec<libc::pid_t>> {
    Ok(std::fs::read_dir("/proc")?
        .filter_map(|entry| entry.ok()?.file_name().to_str()?.parse().ok())
        .collect())
}

pub(super) fn read_process_identity(pid: libc::pid_t) -> io::Result<Option<ProcessIdentity>> {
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
struct ProcStat {
    parent: libc::pid_t,
    group: libc::pid_t,
    session: libc::pid_t,
    zombie: bool,
}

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
#[derive(Debug)]
struct PidNamespace {
    link: std::path::PathBuf,
}

impl PidNamespace {
    /// 外壳 `shell` 的子进程里落在别的 PID namespace 的那个是命名空间的 init（bwrap 只 clone 这一个）；
    /// 还没 clone 出来时为 `None`。
    fn created_by(shell: libc::pid_t) -> Option<Self> {
        let own = std::fs::read_link("/proc/self/ns/pid").ok()?;
        all_pids()
            .ok()?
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

/// 沙箱命令的归属：bwrap 外壳新建的 PID namespace。命名空间在外壳 clone 出 init 之后才认得出来；认出之前
/// 按外壳的进程组算（此时命令还没启动，结束外壳就是结束命令），认出后缓存，不再变。
#[derive(Debug)]
pub(super) struct SandboxMembership {
    namespace: Option<PidNamespace>,
}

impl SandboxMembership {
    /// 只有 bwrap 包装的命令有这层边界；其余按进程组认（`None`）。
    pub(super) fn for_exec(boundary: ExecBoundary) -> Option<Self> {
        match boundary {
            ExecBoundary::ProcessGroup => None,
            ExecBoundary::PidNamespace => Some(Self { namespace: None }),
        }
    }

    /// 每次枚举成员前调用：还没认出命名空间就再认一次。
    pub(super) fn identify(&mut self, shell: libc::pid_t) {
        if self.namespace.is_none() {
            self.namespace = PidNamespace::created_by(shell);
        }
    }

    pub(super) fn contains(&self, identity: &ProcessIdentity, shell: libc::pid_t) -> bool {
        match &self.namespace {
            Some(namespace) => namespace.contains(identity.pid),
            None => identity.group == shell,
        }
    }
}
