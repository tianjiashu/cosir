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
//!
//! 文件按平台分：`posix` 是 macOS 与 Linux 共用的归属与分段清理，进程枚举与身份读法各在 `macos`、
//! `linux`（沙箱命令的命名空间归属也在这里，macOS 没有这层边界），`windows` 是 Job Object。本文件只做选择与对外类型。

#[cfg(target_os = "linux")]
mod linux;
#[cfg(target_os = "macos")]
mod macos;
#[cfg(unix)]
mod posix;
#[cfg(windows)]
mod windows;

// POSIX 的共用归属（`posix`）向平台要进程枚举、身份读法与沙箱另建的边界（`SandboxMembership`），这里只按平台选一份。
#[cfg(target_os = "linux")]
use linux as platform;
#[cfg(target_os = "macos")]
use macos as platform;

#[cfg(unix)]
pub use posix::Containment;
#[cfg(windows)]
pub use windows::Containment;

/// 执行模式命令的进程落在哪里：沙箱层按它怎么启动命令声明，本模块按它认成员（见模块说明）。
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum ExecBoundary {
    /// 拉起的子进程就是命令：认它的进程组。
    ProcessGroup,
    /// 拉起的是 bwrap 外壳，命令在它新建的 PID namespace 里：认这个命名空间。
    #[cfg(target_os = "linux")]
    PidNamespace,
}
