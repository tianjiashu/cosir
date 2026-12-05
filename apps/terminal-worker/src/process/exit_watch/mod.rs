//! 子进程的退出状态，以及观察退出而不回收（POSIX）。
//!
//! 进程归属清理（`containment`）按首进程的 PID 认出组号或会话号，前提是这个 PID 在清理结束前不会
//! 被复用。回收（`wait`）之后 PID 随时可能分给别的进程，所以退出观察与回收分开：这里只经
//! `waitid(WNOWAIT)` 读退出状态、让首进程以僵尸身份继续占着 PID；回收归各运行时，在清理之后做一次。
//! Windows 以句柄与 Job Object 归属，没有复用问题，退出状态直接取自回收结果，没有 `wait_exit` / `poll_exit`。
//!
//! 文件按平台分：`posix` 是观察本身，`siginfo_t` 的读法 macOS 与 Linux 各一份，`windows` 只说明没有信号。

#[cfg(target_os = "linux")]
mod linux;
#[cfg(target_os = "macos")]
mod macos;
#[cfg(unix)]
mod posix;
#[cfg(windows)]
mod windows;

// `posix` 向平台要 `siginfo_t` 的读法，这里只按平台选一份。
#[cfg(target_os = "linux")]
use linux as platform;
#[cfg(target_os = "macos")]
use macos as platform;

#[cfg(unix)]
use posix::exit_signal;
#[cfg(unix)]
pub use posix::{poll_exit, wait_exit};
#[cfg(windows)]
use windows::exit_signal;

/// 子进程怎样结束：正常退出带退出码，被信号结束（POSIX）带信号。两者恰有其一。
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct ChildExit {
    pub code: Option<u32>,
    pub signal: Option<i32>,
}

impl From<std::process::ExitStatus> for ChildExit {
    fn from(status: std::process::ExitStatus) -> Self {
        // Windows 的退出码是 u32（如 0xC000013A），`code()` 按位转成 i32，这里按位还原。
        Self {
            code: status.code().map(|code| code as u32),
            signal: exit_signal(&status),
        }
    }
}
