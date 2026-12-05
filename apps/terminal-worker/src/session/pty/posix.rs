//! POSIX 的 PTY：shell 的退出按 PID 只观察、不回收（回收之后会话号可能被复用，会话清理就会认错进程，
//! 见 `containment`），读端在 slave 全部关闭后报 `EIO`。

use std::sync::Mutex;

use portable_pty::Child;

use crate::process::exit_watch::{poll_exit, ChildExit};

pub const KIND: &str = "unix_pty";

/// 派生 shell 前没有要准备的。
pub fn before_spawn() {}

/// slave 一侧全部关闭后，读 master 得到 `EIO`。
pub fn read_error_is_closed(error: &std::io::Error) -> bool {
    error.raw_os_error() == Some(libc::EIO)
}

/// 按 shell 的 PID（即会话号）观察退出。
pub struct ShellExitWatch {
    pid: u32,
}

impl ShellExitWatch {
    pub fn new(pid: u32) -> Self {
        Self { pid }
    }

    /// shell 已退出时返回退出状态，不回收；不经 `Child`。
    pub fn poll(
        &self,
        _child: &Mutex<Box<dyn Child + Send + Sync>>,
    ) -> anyhow::Result<Option<ChildExit>> {
        Ok(poll_exit(self.pid)?)
    }

    /// 回收前按 PID 读一次退出状态（带信号）：portable_pty 的 `kill` 回收之后按 PID 只得到 ECHILD。
    pub fn before_reap(&self) -> anyhow::Result<Option<ChildExit>> {
        Ok(poll_exit(self.pid)?)
    }
}

#[cfg(test)]
mod tests {
    use super::super::*;
    use std::time::{Duration, Instant};

    // 目的：前台程序不读输入时写入不阻塞调用方；潜在缺陷：控制循环卡在 PTY 写上，心跳、关闭全部停摆。
    #[test]
    fn write_never_blocks_when_the_foreground_program_does_not_read() {
        let spawned = PtyRuntime::spawn(
            vec!["/bin/sleep".into(), "5".into()],
            "/".into(),
            &[],
            Geometry::new(24, 80).unwrap(),
        )
        .unwrap();
        let chunk = vec![b'x'; 64 * 1024];
        let started = Instant::now();
        let mut rejected = None;
        for _ in 0..WRITE_QUEUE_FRAMES + 4 {
            if let Err(error) = spawned.runtime.write(&chunk) {
                rejected = Some(error);
                break;
            }
        }
        assert_eq!(rejected, Some(WriteRejected::Full));
        assert!(started.elapsed() < Duration::from_secs(1));
        spawned.runtime.terminate().unwrap();
    }
}
