//! Windows 的 ConPTY：shell 的退出按句柄观察（PTY 层不区分信号），读端在管道断开时报
//! `ERROR_BROKEN_PIPE`；派生前要清掉继承来的「忽略 Ctrl+C」。

use std::sync::Mutex;

use portable_pty::Child;

use crate::process::exit_watch::ChildExit;

pub const KIND: &str = "conpty";

/// 清掉从上游继承来的「忽略 Ctrl+C」，shell 才收得到用户在 ConPTY 里按的 Ctrl+C。
///
/// 这个属性随 `CreateProcess` 一路继承：以 `CREATE_NEW_PROCESS_GROUP` 启动、或调过
/// `SetConsoleCtrlHandler(NULL, TRUE)` 的祖先进程（CI 的执行器、部分启动器与 IDE）会让后端、本 worker 直到
/// shell 全都忽略 Ctrl+C，前台命令打不断。属性是进程级的，在派生 shell 之前清一次即可；worker 自己的控制台
/// 没人发 Ctrl+C，不受影响。失败只意味着保持继承来的状态，没有别的补救，忽略返回值。
pub fn before_spawn() {
    unsafe { windows_sys::Win32::System::Console::SetConsoleCtrlHandler(None, 0) };
}

pub fn read_error_is_closed(error: &std::io::Error) -> bool {
    matches!(
        error.raw_os_error(),
        Some(code) if code == windows_sys::Win32::Foundation::ERROR_BROKEN_PIPE as i32
    )
}

/// 按 `Child` 句柄观察退出，没有 PID 复用问题，不记 PID。
pub struct ShellExitWatch;

impl ShellExitWatch {
    pub fn new(_pid: u32) -> Self {
        Self
    }

    pub fn poll(
        &self,
        child: &Mutex<Box<dyn Child + Send + Sync>>,
    ) -> anyhow::Result<Option<ChildExit>> {
        let mut child = child
            .lock()
            .map_err(|_| anyhow::anyhow!("pty child lock poisoned"))?;
        Ok(child.try_wait()?.map(|status| ChildExit {
            code: Some(status.exit_code()),
            signal: None,
        }))
    }

    /// 回收前读不到比回收结果更多的信息：交给回收结果。
    pub fn before_reap(&self) -> anyhow::Result<Option<ChildExit>> {
        Ok(None)
    }
}
