//! Windows 还没有限制模式（见 AGENTS 待办「Agent 终端权限」）：只有完全访问权限能启动命令，这里如实拒绝。

use super::ExecutionPolicy;
use std::process::Command;

pub(super) const GRANTS_ENFORCEABLE: bool = false;

/// 不联网的命令有没有自己的回环：没有。限制模式未实现，能启动的命令都不进沙箱，localhost 就是宿主机的回环。
/// Worker 运行时不读它：这是给后端的平台声明（后端契约测试按名字解析本文件）。
#[allow(dead_code)]
pub(super) const PRIVATE_LOOPBACK: bool = false;

/// 不会用到（`command` 总是拒绝），给出与不进沙箱时相同的归属，保持各平台同一组事实。
pub(super) const BOUNDARY: crate::process::containment::ExecBoundary =
    crate::process::containment::ExecBoundary::ProcessGroup;

pub fn command(
    _program: &str,
    _args: &[String],
    _policy: &ExecutionPolicy,
) -> anyhow::Result<Command> {
    anyhow::bail!("terminal sandbox is not supported on this platform")
}
