//! Windows 进程没有信号：结局只有退出码。

pub(super) fn exit_signal(_status: &std::process::ExitStatus) -> Option<i32> {
    None
}
