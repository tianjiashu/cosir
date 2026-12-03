//! 仅包装 Agent 命令；交互会话不经过这里。策略事实由后端提供，平台层只负责落实。

mod grants;
#[cfg(target_os = "linux")]
mod linux;
#[cfg(target_os = "linux")]
mod linux_seccomp;
#[cfg(target_os = "macos")]
mod macos;
mod policy;

use crate::process::containment::ExecBoundary;
pub use policy::ExecutionPolicy;
use std::process::Command;

/// 要拉起的进程，以及命令的进程会落在哪里：怎么包装命令的一方才知道后者，由它一并声明，
/// 进程归属（`containment`）据此认成员。
pub struct SandboxCommand {
    pub command: Command,
    pub boundary: ExecBoundary,
}

/// 包装前保持 argv 边界，不把命令再拼成一层 shell 文本。
pub fn command(
    program: &str,
    args: &[String],
    policy: &ExecutionPolicy,
) -> anyhow::Result<SandboxCommand> {
    if policy.full_access {
        let mut command = Command::new(program);
        command.args(args);
        return Ok(SandboxCommand {
            command,
            boundary: ExecBoundary::ProcessGroup,
        });
    }
    policy.validate()?;
    // macOS 的 sandbox-exec 原地 exec 成命令，拉起的就是命令本身。
    #[cfg(target_os = "macos")]
    {
        Ok(SandboxCommand {
            command: macos::command(program, args, policy)?,
            boundary: ExecBoundary::ProcessGroup,
        })
    }
    // bwrap 留下外壳与命名空间 init 两层，命令在新 PID namespace 里。
    #[cfg(target_os = "linux")]
    {
        Ok(SandboxCommand {
            command: linux::command(program, args, policy)?,
            boundary: ExecBoundary::PidNamespace,
        })
    }
    #[cfg(not(any(target_os = "linux", target_os = "macos")))]
    {
        anyhow::bail!("terminal sandbox is not supported on this platform")
    }
}

/// `--probe-sandbox` 表示「系统确定拒绝沙箱」的退出码，与后端 `Constant.Terminal.SANDBOX_PROBE_REFUSED_EXIT`
/// 同值（跨语言契约测试守着）。0 是支持；其余任何退出（含崩溃）都只表示这次没探出结论。
pub const PROBE_REFUSED_EXIT: i32 = 3;

/// 一次探测的结论。后端只缓存确定的两种：把「探测本身没跑起来」（临时目录、拉起进程失败）当成不支持，
/// 会在整个后端进程里把新会话降成完全访问权限，所以它必须与系统拒绝分开报。
pub enum ProbeVerdict {
    Supported,
    /// 平台没有沙箱、沙箱组件缺失，或沙箱里的最小命令被系统拒绝：重探也不会变。
    Refused(String),
    /// 探测的准备或拉起失败：换个时刻可能就好了。
    Inconclusive(String),
}

impl ProbeVerdict {
    /// 原因写 stderr（后端把它当说明），返回进程退出码。
    pub fn report(self) -> i32 {
        match self {
            Self::Supported => 0,
            Self::Refused(reason) => {
                eprintln!("{reason}");
                PROBE_REFUSED_EXIT
            }
            Self::Inconclusive(reason) => {
                eprintln!("{reason}");
                1
            }
        }
    }
}

/// 真正运行一次最小沙箱；探测失败不允许降级裸跑。
pub fn probe() -> ProbeVerdict {
    let root = match tempfile::tempdir().and_then(|root| Ok((root.path().canonicalize()?, root))) {
        Ok(root) => root,
        Err(error) => {
            return ProbeVerdict::Inconclusive(format!("sandbox probe setup failed: {error}"))
        }
    };
    let policy = ExecutionPolicy {
        full_access: false,
        network: false,
        writable_roots: vec![root.0],
        writable_exceptions: Vec::new(),
        denied_read: Vec::new(),
        readable_exceptions: Vec::new(),
        readonly_roots: Vec::new(),
        grants: Default::default(),
    };
    let mut command = match command("/bin/sh", &["-c".into(), "exit 0".into()], &policy) {
        Ok(sandboxed) => sandboxed.command,
        Err(error) => return ProbeVerdict::Refused(format!("{error:#}")),
    };
    match command.status() {
        Ok(status) if status.success() => ProbeVerdict::Supported,
        Ok(_) => ProbeVerdict::Refused("the operating system refused the terminal sandbox".into()),
        Err(error) => ProbeVerdict::Inconclusive(format!("sandbox probe could not start: {error}")),
    }
}
