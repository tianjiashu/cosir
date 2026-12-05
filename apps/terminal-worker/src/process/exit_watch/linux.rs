//! Linux 的 `siginfo_t` 把 PID 与状态放在联合体里，只能经 libc 的访问方法读。

pub(super) fn siginfo_pid_status(info: &libc::siginfo_t) -> (libc::pid_t, libc::c_int) {
    unsafe { (info.si_pid(), info.si_status()) }
}
