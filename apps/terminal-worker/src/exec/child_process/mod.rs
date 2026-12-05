//! 执行模式命令进程的平台差异，只有两件事：怎么配置启动参数（`configure_launch`），怎么观察退出
//! （`watch_exit`：POSIX 只观察、`Child` 交回主循环在清理之后回收；Windows 按句柄等待并回收）。

#[cfg(unix)]
mod posix;
#[cfg(windows)]
mod windows;

#[cfg(unix)]
pub use posix::{configure_launch, watch_exit};
#[cfg(windows)]
pub use windows::{configure_launch, watch_exit};
