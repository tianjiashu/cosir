//! Windows：参数可按原文传（cmd 自己解析引号），不开控制台窗口；退出按句柄等待并回收。

use std::os::windows::process::CommandExt;
use std::process::{Child, Command};
use std::sync::mpsc::Sender;
use std::thread;

use crate::worker::drive::DriveEvent;

/// 放入全部参数（Windows 只有完全访问权限，沙箱层不放参数），`raw_args` 时不做转义；以 `CREATE_NO_WINDOW` 启动。
pub fn configure_launch(
    command: &mut Command,
    args: &[String],
    raw_args: bool,
    _full_access: bool,
) -> anyhow::Result<()> {
    if raw_args {
        for arg in args {
            command.raw_arg(arg);
        }
    } else {
        command.args(args);
    }
    command.creation_flags(windows_sys::Win32::System::Threading::CREATE_NO_WINDOW);
    Ok(())
}

/// 按句柄等待并回收，没有 PID 复用问题，drive 不再持有 `Child`（返回 `None`）。
pub fn watch_exit(mut child: Child, sender: Sender<DriveEvent>) -> Option<Child> {
    thread::spawn(move || {
        let event = match child.wait() {
            Ok(status) => DriveEvent::ChildExited(status.into()),
            Err(error) => DriveEvent::ChildWaitFailed(error.to_string()),
        };
        let _ = sender.send(event);
    });
    None
}
