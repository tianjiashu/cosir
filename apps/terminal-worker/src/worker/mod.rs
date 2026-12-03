//! worker 入口：读首帧定模式，再交给会话模式（`session`）或执行模式（`exec`）运行到结束。
//! 两种模式共用控制帧读线程、心跳时限与主循环（`drive`），结局由 `lifecycle` 裁决。

pub mod drive;
pub mod lifecycle;

use std::io;
use std::sync::mpsc::Sender;
use std::sync::Arc;
use std::thread;
use std::time::Duration;

use crate::protocol::frame_writer::{FrameWriter, SharedFrameWriter};
use crate::protocol::{read_control_frame, ControlFrame};
use crate::worker::drive::DriveEvent;

/// 超过这个时限没收到心跳，视为后端已不在，按关闭收尾。后端的发送间隔
/// （`Constant.Terminal.WORKER_HEARTBEAT_SECONDS`）至少要能在时限内发三次，跨语言守卫在后端测试。
pub const HEARTBEAT_TIMEOUT: Duration = Duration::from_secs(15);

pub fn run(instance_id: String) -> anyhow::Result<()> {
    let output: SharedFrameWriter = Arc::new(FrameWriter::new(io::stdout()));
    // 首帧在读线程起来之前同步读：它决定模式，模式再决定读线程把观察交给谁。`Stdin` 的缓冲是
    // 进程级的，之后读线程接着读不会丢字节。
    let first = read_control_frame(&mut io::stdin().lock())?;
    match first {
        None => Ok(()),
        Some(ControlFrame::StartSession {
            shell,
            shell_kind,
            cwd,
            integration,
        }) => {
            if shell_kind.trim().is_empty() {
                anyhow::bail!("start_session requires a shell_kind");
            }
            crate::session::run(instance_id, output, shell, shell_kind, cwd, integration)
        }
        Some(ControlFrame::StartExec {
            program,
            args,
            raw_args,
            cwd,
            policy,
        }) => crate::exec::run(instance_id, output, program, args, raw_args, cwd, *policy),
        Some(_) => anyhow::bail!("first terminal worker frame must be start_session or start_exec"),
    }
}

/// 控制帧读线程：读不出或不合法时带原因原文（含 serde 指出的字段）报 `ControlFailed`。
pub fn spawn_control_reader(sender: Sender<DriveEvent>) {
    thread::spawn(move || {
        let stdin = io::stdin();
        let mut reader = stdin.lock();
        loop {
            let event = match read_control_frame(&mut reader) {
                Ok(Some(frame)) => DriveEvent::Control(frame),
                Ok(None) => DriveEvent::BackendEof,
                Err(error) => DriveEvent::ControlFailed(format!("{error:#}")),
            };
            let last = !matches!(event, DriveEvent::Control(_));
            if sender.send(event).is_err() || last {
                return;
            }
        }
    });
}
