//! 两种模式共用的主循环：心跳、控制帧分派、各种失败、清理与唯一的 `exit`。
//!
//! 主循环只认这里的 `DriveEvent`：控制帧读线程、输出读线程与退出观察线程都把观察交给它，结局由
//! `LifecycleArbiter` 裁决。模式（`Mode`）只提供自己才有的部分：写入与调整尺寸、怎样清理进程树、
//! 观察到退出后怎样回收、每轮要不要补发什么。两份主循环各写一份时已经分叉过（通道断开不发 `exit`、
//! 会话模式停止后不等 shell 退出就发 `exit` 而丢了退出状态），所以收尾顺序只在这里写一次：
//!
//! 停止请求 → 清理整个进程树（只做一次）→ 等子进程退出与输出排空（停止后有 `STOP_EXIT_TIMEOUT` 上限）
//! → 发唯一的 `exit`。子进程自己先退出时同样先清理（它留下的进程还握着输出），再回收、排空、发 `exit`。

use std::sync::mpsc::{Receiver, RecvTimeoutError};
use std::time::{Duration, Instant};

use crate::process::exit_watch::ChildExit;
use crate::protocol::frame_writer::SharedFrameWriter;
use crate::protocol::{ControlFrame, ExitReason, WorkerEvent};
use crate::worker::lifecycle::LifecycleArbiter;
use crate::worker::HEARTBEAT_TIMEOUT;

const POLL_INTERVAL: Duration = Duration::from_millis(100);

/// 交给主循环的观察。
pub enum DriveEvent {
    Control(ControlFrame),
    /// 后端关闭了 stdin（正常停止，或后端进程已不在）。
    BackendEof,
    /// 以下几种失败带上原因原文：exit 的 message 是排查它们的唯一线索。
    ControlFailed(String),
    OutputEof,
    /// 输出读不下去（会话模式的 PTY 读错）；执行模式的管道读错不改变结局，按输出结束报。
    OutputReadFailed(String),
    /// 往 stdout 写帧失败：后端已不在，`exit` 也发不出去。
    BackendOutputFailed,
    ChildExited(ChildExit),
    ChildWaitFailed(String),
}

/// 模式处理一个控制帧的结果。
pub enum FrameOutcome {
    Handled,
    Stop(ExitReason, String),
    /// 帧写不出去（stdout 断开），与 `BackendOutputFailed` 同样收尾。
    OutputBroken,
}

/// 一种运行模式在主循环里的钩子。会话模式与执行模式是两个真实实现。
pub trait Mode {
    /// `exit.message` 里怎么称呼子进程。
    const CHILD: &'static str;

    /// 本模式的控制帧（写入、调整尺寸）；心跳、关闭与重复启动由主循环处理。
    fn on_frame(&mut self, frame: ControlFrame, output: &SharedFrameWriter) -> FrameOutcome;

    /// 清理整个进程树；主循环保证只调用一次。清理时顺带回收了子进程的模式返回它的退出状态
    /// （会话模式：回收之后退出观察线程就看不到它了）。
    fn terminate(&mut self) -> anyhow::Result<Option<ChildExit>>;

    /// 观察到子进程退出、且已清理之后回收它（执行模式：观察线程只观察、不回收）。
    fn reap(&mut self) {}

    /// 每轮补发（会话模式补发合并中的画面）；`Err` 表示 stdout 已断开。
    fn tick(&mut self, _output: &SharedFrameWriter) -> anyhow::Result<()> {
        Ok(())
    }
}

/// 驱动一种模式直到发出 `exit`（或 stdout 断开）。
pub fn drive<M: Mode>(mode: M, output: &SharedFrameWriter, events: &Receiver<DriveEvent>) {
    Drive {
        mode,
        output,
        lifecycle: LifecycleArbiter::running(),
        cleaned: false,
    }
    .run(events);
}

struct Drive<'a, M: Mode> {
    mode: M,
    output: &'a SharedFrameWriter,
    lifecycle: LifecycleArbiter,
    cleaned: bool,
}

impl<M: Mode> Drive<'_, M> {
    fn run(mut self, events: &Receiver<DriveEvent>) {
        let mut last_heartbeat = Instant::now();
        loop {
            if last_heartbeat.elapsed() >= HEARTBEAT_TIMEOUT {
                self.stop(ExitReason::HeartbeatTimeout, None);
                last_heartbeat = Instant::now();
            }
            match events.recv_timeout(POLL_INTERVAL) {
                Ok(DriveEvent::Control(frame)) => match frame {
                    ControlFrame::Heartbeat => last_heartbeat = Instant::now(),
                    ControlFrame::Shutdown => self.stop(ExitReason::Stopped, None),
                    ControlFrame::StartSession { .. } | ControlFrame::StartExec { .. } => {
                        let _ = self.output.send(&WorkerEvent::Error {
                            code: "already_started",
                            message: None,
                        });
                    }
                    frame => match self.mode.on_frame(frame, self.output) {
                        FrameOutcome::Handled => {}
                        FrameOutcome::Stop(reason, message) => self.stop(reason, Some(message)),
                        FrameOutcome::OutputBroken => return self.abandon(),
                    },
                },
                Ok(DriveEvent::BackendEof) => self.stop(ExitReason::Stopped, None),
                Ok(DriveEvent::ControlFailed(message))
                | Ok(DriveEvent::OutputReadFailed(message)) => {
                    self.stop(ExitReason::Failed, Some(message))
                }
                Ok(DriveEvent::BackendOutputFailed) => return self.abandon(),
                Ok(DriveEvent::OutputEof) => self.lifecycle.observe_output_eof(),
                Ok(DriveEvent::ChildExited(status)) => {
                    self.lifecycle.observe_child_exit(status);
                    // 自己结束也清理：它用 `&` / `nohup` 留下的进程还握着输出。
                    self.cleanup();
                    self.mode.reap();
                }
                Ok(DriveEvent::ChildWaitFailed(error)) => {
                    // 清理时已回收了子进程（会话模式），观察线程随后的报错没有意义。
                    if !self.lifecycle.child_exited() {
                        let message = format!("waiting for the {} failed: {error}", M::CHILD);
                        self.stop(ExitReason::Failed, Some(message));
                        return self.publish();
                    }
                }
                Err(RecvTimeoutError::Timeout) => {}
                Err(RecvTimeoutError::Disconnected) => {
                    self.stop(
                        ExitReason::Failed,
                        Some("internal event channel closed".into()),
                    );
                    return self.publish();
                }
            }
            if self.mode.tick(self.output).is_err() {
                return self.abandon();
            }
            if self.lifecycle.exit_ready() {
                return self.publish();
            }
        }
    }

    /// 停止请求：结局由仲裁器记下（子进程已先退出时不改写），随后清理。
    fn stop(&mut self, reason: ExitReason, message: Option<String>) {
        self.lifecycle.request_stop(reason, message);
        self.cleanup();
    }

    /// 清理只做一次；清理失败只是诊断，不改变结局。
    fn cleanup(&mut self) {
        if std::mem::replace(&mut self.cleaned, true) {
            return;
        }
        match self.mode.terminate() {
            Ok(Some(status)) => self.lifecycle.observe_child_exit(status),
            Ok(None) => {}
            Err(error) => {
                let reported = self.output.send(&WorkerEvent::Error {
                    code: "cleanup_failed",
                    message: Some(format!("{error:#}")),
                });
                if reported.is_err() {
                    eprintln!("terminal cleanup failed after stdout closed: {error:#}");
                }
            }
        }
    }

    /// 发唯一的 `exit`（之前确保已清理）。
    fn publish(mut self) {
        self.cleanup();
        if let Some((reason, status, message)) = self.lifecycle.publish_exit() {
            let _ = self.output.send(&WorkerEvent::Exit {
                reason,
                exit_code: status.and_then(|status| status.code),
                signal: status.and_then(|status| status.signal),
                message,
            });
        }
    }

    /// stdout 已断开：清理照做，`cleanup_failed` 与 `exit` 都发不出去了，清理失败只能写 stderr（后端把
    /// worker 的 stderr 记进日志）。未回收的子进程随 worker 退出交给 init。
    fn abandon(mut self) {
        self.cleanup();
    }
}
