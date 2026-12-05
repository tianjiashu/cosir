//! macOS 的 `siginfo_t` 把 PID 与状态放在普通字段里。

pub(super) fn siginfo_pid_status(info: &libc::siginfo_t) -> (libc::pid_t, libc::c_int) {
    (info.si_pid, info.si_status)
}
