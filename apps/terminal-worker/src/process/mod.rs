//! 命令进程的归属与退出观察：两种模式共用（清理整组、只观察不回收的退出等待）。

pub mod containment;
pub mod exit_watch;
