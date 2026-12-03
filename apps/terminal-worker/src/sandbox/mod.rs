//! 仅包装 Agent 命令；交互会话不经过这里。策略事实由后端提供，平台层只负责落实。

mod grants;
#[cfg(target_os = "linux")]
mod linux;
#[cfg(target_os = "linux")]
mod linux_seccomp;
#[cfg(target_os = "macos")]
mod macos;
mod policy;

use crate::containment::ExecBoundary;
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

/// 真正运行一次最小沙箱；探测失败不允许降级裸跑。
pub fn probe() -> anyhow::Result<()> {
    let root = tempfile::tempdir()?;
    let policy = ExecutionPolicy {
        full_access: false,
        network: false,
        writable_roots: vec![root.path().canonicalize()?],
        writable_exceptions: Vec::new(),
        denied_read: Vec::new(),
        readable_exceptions: Vec::new(),
        readonly_roots: Vec::new(),
        grants: Default::default(),
    };
    let result = command("/bin/sh", &["-c".into(), "exit 0".into()], &policy)?
        .command
        .status()?;
    anyhow::ensure!(
        result.success(),
        "the operating system refused the terminal sandbox"
    );
    Ok(())
}
