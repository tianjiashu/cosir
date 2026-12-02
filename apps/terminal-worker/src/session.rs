use std::io;
use std::sync::atomic::Ordering;
use std::sync::mpsc::{self, RecvTimeoutError, Sender};
use std::sync::{Arc, Mutex};
use std::thread;
use std::time::{Duration, Instant};

use base64::engine::general_purpose::STANDARD as BASE64;
use base64::Engine;

use crate::exit_watch::ChildExit;
use crate::geometry::Geometry;
use crate::io::SharedFrameWriter;
use crate::lifecycle::LifecycleArbiter;
use crate::protocol::{
    encode_input, ControlFrame, ExitReason, PtyHandshake, WorkerEvent, MAX_OUTPUT_CHUNK_BYTES,
};
use crate::pty::{PtyRuntime, WriteRejected};
use crate::shell_integration::{ShellLaunch, ShellParser};
use crate::terminal_screen::TerminalScreen;
use crate::worker::{spawn_control_reader, ControlEvent, HEARTBEAT_TIMEOUT};

/// 读线程推进输出与控制线程 resize 共用；持锁期间发出的帧因此保持字节流顺序。
type SharedScreen = Arc<Mutex<TerminalScreen>>;

/// 屏幕帧（Agent 观察用的整屏快照）最多多久发一次。每读一块输出就整屏重发时，开销按「输出块数 × 屏幕
/// 大小」增长：500×1000 的终端里 1.8 MB 输出发了 1764 帧、共 1.57 GB、用了 56 秒。合并后开销只随时间
/// 增长；shell 标记与 resize 处立即发布（保住「标记之前的画面」这条顺序），输出停了由控制循环补发。
/// 前端终端画面用逐块照发的原始输出，不受影响。
const SCREEN_PUBLISH_INTERVAL: Duration = Duration::from_millis(50);
/// 一帧历史最多装多少字节（按转义后的上界估）：合并之后两帧之间滚出的历史可能很多，分片发送，不丢行。
const HISTORY_FRAME_BUDGET: usize = 1024 * 1024;

/// 什么时候发布：`Now` 用于 shell 标记、resize 与输出结束，`Due` 用于逐块输出与控制循环补发。
#[derive(Clone, Copy)]
enum Publish {
    Now,
    Due,
}

enum InternalEvent {
    Control(ControlFrame),
    BackendEof,
    ControlFailed,
    PtyOutputEof,
    PtyOutputReadFailed,
    BackendOutputFailed,
    ChildExited(ChildExit),
    ChildWaitFailed,
}

impl From<ControlEvent> for InternalEvent {
    fn from(event: ControlEvent) -> Self {
        match event {
            ControlEvent::Frame(frame) => Self::Control(frame),
            ControlEvent::BackendEof => Self::BackendEof,
            ControlEvent::Failed => Self::ControlFailed,
        }
    }
}

/// 会话模式：PTY + 屏幕模型 + shell 集成，直到会话结束（关闭、shell 自己退出、后端断开）。
pub fn run(
    instance_id: String,
    output: SharedFrameWriter,
    shell: Vec<String>,
    shell_kind: String,
    cwd: String,
    integration: String,
) -> anyhow::Result<()> {
    let launch = ShellLaunch::prepare(shell, &shell_kind, &integration);
    let geometry = Geometry::DEFAULT;
    let spawned = PtyRuntime::spawn(launch.argv.clone(), cwd, &launch.env, geometry)?;
    let (events_tx, events_rx) = mpsc::channel();
    spawn_control_reader(events_tx.clone());
    let runtime = spawned.runtime;
    let terminal_screen = TerminalScreen::new(geometry);
    let bracketed_paste = terminal_screen.bracketed_paste_flag();
    let screen: SharedScreen = Arc::new(Mutex::new(terminal_screen));
    output.send(&WorkerEvent::Handshake {
        instance_id,
        pid: std::process::id(),
        mode: "session",
        pty: Some(PtyHandshake {
            pty_kind: pty_kind(),
            rows: geometry.rows,
            columns: geometry.cols,
        }),
    })?;
    if let Some(reason) = launch.unavailable {
        output.send(&WorkerEvent::Shell {
            event: serde_json::json!({"kind":"unavailable", "reason":reason}),
        })?;
    }
    spawn_pty_reader(
        spawned.reader,
        runtime.clone(),
        screen.clone(),
        output.clone(),
        events_tx.clone(),
        ShellParser::new(launch.token.clone()),
    );
    spawn_child_watcher(runtime.clone(), events_tx.clone());

    let mut last_heartbeat = Instant::now();
    let mut lifecycle = LifecycleArbiter::running();
    loop {
        if last_heartbeat.elapsed() >= HEARTBEAT_TIMEOUT {
            end_session(
                &runtime,
                &output,
                &mut lifecycle,
                Some((ExitReason::HeartbeatTimeout, None)),
            );
            return Ok(());
        }

        match events_rx.recv_timeout(Duration::from_millis(100)) {
            Ok(InternalEvent::Control(frame)) => match frame {
                ControlFrame::Write { input } => {
                    let data = match encode_input(input, bracketed_paste.load(Ordering::Relaxed)) {
                        Ok(data) => data,
                        Err(rejection) => {
                            let _ = output.send(&WorkerEvent::Error {
                                code: rejection.code(),
                                message: Some(rejection.message()),
                            });
                            continue;
                        }
                    };
                    match runtime.write(&data) {
                        Ok(()) => {}
                        // 前台程序迟迟不读输入、写入队列已满：只拒绝这一次，控制循环照常响应。
                        Err(WriteRejected::Full) => {
                            let _ = output.send(&WorkerEvent::Error {
                                code: "input_backpressure",
                                message: None,
                            });
                        }
                        Err(WriteRejected::Closed) => {
                            end_session(
                                &runtime,
                                &output,
                                &mut lifecycle,
                                Some((ExitReason::Failed, Some("pty write failed"))),
                            );
                            return Ok(());
                        }
                    }
                }
                ControlFrame::Resize { rows, cols } => {
                    let rejected = match Geometry::new(rows, cols) {
                        Ok(geometry) => match resize_terminal(&screen, &runtime, &output, geometry)
                        {
                            Ok(ResizeOutcome::Applied) => None,
                            Ok(ResizeOutcome::PtyFailed(message)) => Some(message),
                            Err(_) => {
                                // 屏幕帧发不出去等同 stdout 断开，与读线程的输出失败同样收尾。
                                let _ = runtime.terminate();
                                return Ok(());
                            }
                        },
                        Err(error) => Some(error.to_string()),
                    };
                    if let Some(message) = rejected {
                        let _ = output.send(&WorkerEvent::Error {
                            code: "resize_rejected",
                            message: Some(message),
                        });
                    }
                }
                ControlFrame::Heartbeat => last_heartbeat = Instant::now(),
                ControlFrame::Shutdown => {
                    end_session(
                        &runtime,
                        &output,
                        &mut lifecycle,
                        Some((ExitReason::Stopped, None)),
                    );
                    return Ok(());
                }
                ControlFrame::StartSession { .. } | ControlFrame::StartExec { .. } => {
                    let _ = output.send(&WorkerEvent::Error {
                        code: "already_started",
                        message: None,
                    });
                }
            },
            Ok(InternalEvent::BackendEof) => {
                end_session(
                    &runtime,
                    &output,
                    &mut lifecycle,
                    Some((ExitReason::Stopped, None)),
                );
                return Ok(());
            }
            Ok(InternalEvent::ControlFailed) => {
                end_session(
                    &runtime,
                    &output,
                    &mut lifecycle,
                    Some((ExitReason::Failed, Some("invalid control frame"))),
                );
                return Ok(());
            }
            Ok(InternalEvent::BackendOutputFailed) => {
                let _ = runtime.terminate();
                return Ok(());
            }
            Ok(InternalEvent::PtyOutputEof) => {
                lifecycle.observe_output_eof();
            }
            Ok(InternalEvent::PtyOutputReadFailed) => {
                end_session(
                    &runtime,
                    &output,
                    &mut lifecycle,
                    Some((ExitReason::Failed, Some("pty output read failed"))),
                );
                return Ok(());
            }
            Ok(InternalEvent::ChildExited(status)) => {
                lifecycle.observe_child_exit(status);
            }
            Ok(InternalEvent::ChildWaitFailed) => {
                end_session(
                    &runtime,
                    &output,
                    &mut lifecycle,
                    Some((ExitReason::Failed, Some("waiting for the shell failed"))),
                );
                return Ok(());
            }
            Err(RecvTimeoutError::Timeout) => {}
            Err(RecvTimeoutError::Disconnected) => {
                end_session(
                    &runtime,
                    &output,
                    &mut lifecycle,
                    Some((ExitReason::Failed, Some("internal event channel closed"))),
                );
                return Ok(());
            }
        }

        // 补发合并中的画面：输出停了，读线程不会再来发布。
        let flushed = match screen.lock() {
            Ok(mut screen) => publish_screen(&mut screen, &output, Publish::Due).is_ok(),
            Err(_) => false,
        };
        if !flushed {
            // 与读线程的 BackendOutputFailed 同样收尾：stdout 断了，exit 也发不出去。
            let _ = runtime.terminate();
            return Ok(());
        }

        if lifecycle.exit_ready() {
            end_session(&runtime, &output, &mut lifecycle, None);
            return Ok(());
        }
    }
}

fn spawn_pty_reader(
    mut reader: Box<dyn io::Read + Send>,
    runtime: Arc<PtyRuntime>,
    screen: SharedScreen,
    output: SharedFrameWriter,
    sender: Sender<InternalEvent>,
    mut shell_parser: ShellParser,
) {
    thread::spawn(move || {
        // 查询应答（光标位置、设备属性等）与输入共用写入队列；队列满时只丢这一次应答，之后照常
        // 应答——永久停答会让依赖查询的程序（prompt_toolkit、crossterm 类 TUI）一直等下去。告警只发
        // 一次，避免背压期间刷屏。
        let mut query_failure_reported = false;
        let mut buffer = vec![0_u8; MAX_OUTPUT_CHUNK_BYTES];
        loop {
            match reader.read(&mut buffer) {
                Ok(0) => {
                    // 输出结束：把合并中的最后画面发出去，再报 EOF。
                    if let Ok(mut screen) = screen.lock() {
                        let _ = publish_screen(&mut screen, &output, Publish::Now);
                    }
                    let _ = sender.send(InternalEvent::PtyOutputEof);
                    return;
                }
                Ok(size) => {
                    // 整块持锁：resize 只能落在块与块之间，不会切开语义事件与其前置输出。
                    let Ok(mut screen) = screen.lock() else {
                        let _ = sender.send(InternalEvent::PtyOutputReadFailed);
                        return;
                    };
                    let mut start = 0;
                    for (index, byte) in buffer[..size].iter().enumerate() {
                        screen.advance(*byte);
                        for reply in screen.take_replies() {
                            if runtime.write(reply.as_bytes()).is_err() && !query_failure_reported {
                                query_failure_reported = true;
                                let _ = output.send(&WorkerEvent::Error {
                                    code: "query_response_failed",
                                    message: None,
                                });
                            }
                        }
                        if let Some(event) = shell_parser.advance(*byte) {
                            // 标记之前的原始字节先交付；同一块内的后续输出不能越过语义事件。
                            if output
                                .send(&WorkerEvent::Output {
                                    data_base64: BASE64.encode(&buffer[start..=index]),
                                })
                                .is_err()
                                || publish_screen(&mut screen, &output, Publish::Now).is_err()
                                || output.send(&WorkerEvent::Shell { event }).is_err()
                            {
                                let _ = sender.send(InternalEvent::BackendOutputFailed);
                                return;
                            }
                            start = index + 1;
                        }
                    }
                    if start < size
                        && output
                            .send(&WorkerEvent::Output {
                                data_base64: BASE64.encode(&buffer[start..size]),
                            })
                            .is_err()
                    {
                        let _ = sender.send(InternalEvent::BackendOutputFailed);
                        return;
                    }
                    if publish_screen(&mut screen, &output, Publish::Due).is_err() {
                        let _ = sender.send(InternalEvent::BackendOutputFailed);
                        return;
                    }
                }
                Err(error) => {
                    let event = if pty_read_is_terminal_eof(&runtime, &error) {
                        InternalEvent::PtyOutputEof
                    } else {
                        InternalEvent::PtyOutputReadFailed
                    };
                    let _ = sender.send(event);
                    return;
                }
            }
        }
    });
}

enum ResizeOutcome {
    Applied,
    /// PTY 拒绝调整：屏幕内核未动，尺寸保持原样。
    PtyFailed(String),
}

/// PTY 与屏幕内核在同一临界区调整，随后移交缩行推出的历史并发布新尺寸画面。
///
/// 先调 PTY：它失败时屏幕不动，两边尺寸不会分叉；shell 收到 SIGWINCH 后的重绘
/// 要等本函数释放屏幕锁才会被读线程解析，因此一定按新尺寸处理。
/// `Err` 只表示帧写出失败（stdout 断开）。
fn resize_terminal(
    screen: &SharedScreen,
    runtime: &PtyRuntime,
    output: &SharedFrameWriter,
    geometry: Geometry,
) -> anyhow::Result<ResizeOutcome> {
    let mut screen = screen
        .lock()
        .map_err(|_| anyhow::anyhow!("terminal screen lock poisoned"))?;
    if let Err(error) = runtime.resize(geometry) {
        return Ok(ResizeOutcome::PtyFailed(format!(
            "pty resize failed: {error}"
        )));
    }
    screen.resize(geometry);
    screen.drain_history();
    publish_screen(&mut screen, output, Publish::Now)?;
    Ok(ResizeOutcome::Applied)
}

/// 发布自上次以来的变化：先按预算分片发滚出的历史，再发整屏快照；`Err` 只来自 stdout 写失败（后端已不在）。
fn publish_screen(
    screen: &mut TerminalScreen,
    output: &SharedFrameWriter,
    when: Publish,
) -> anyhow::Result<()> {
    let interval = match when {
        Publish::Now => Duration::ZERO,
        Publish::Due => SCREEN_PUBLISH_INTERVAL,
    };
    if !screen.due(interval) {
        return Ok(());
    }
    let Some((snapshot, history)) = screen.take_update() else {
        return Ok(());
    };
    let mut lines = Vec::new();
    let mut size = 0;
    for line in history {
        // JSON 转义最多把一字节变两字节；单行有上限（列数 × 每格上限），总能装进一帧。
        let cost = line.len() * 2 + 4;
        if !lines.is_empty() && size + cost > HISTORY_FRAME_BUDGET {
            output.send(&WorkerEvent::History {
                lines: std::mem::take(&mut lines),
            })?;
            size = 0;
        }
        size += cost;
        lines.push(line);
    }
    if !lines.is_empty() {
        output.send(&WorkerEvent::History { lines })?;
    }
    output.send(&WorkerEvent::Screen { screen: snapshot })?;
    Ok(())
}

/// 会话的唯一收尾：`stop` 为这次停止的原因（shell 已先退出时仲裁器不改写结局），清理整个会话、
/// 回收 shell，再发唯一的 `exit`。清理失败只是诊断，不改变结局。每个调用点随后都结束主循环。
fn end_session(
    runtime: &PtyRuntime,
    output: &SharedFrameWriter,
    lifecycle: &mut LifecycleArbiter,
    stop: Option<(ExitReason, Option<&str>)>,
) {
    if let Some((reason, message)) = stop {
        lifecycle.request_stop(reason, message.map(str::to_owned));
    }
    if let Err(error) = runtime.terminate() {
        let _ = output.send(&WorkerEvent::Error {
            code: "cleanup_failed",
            message: Some(error.to_string()),
        });
    }
    if let Some((reason, status, message)) = lifecycle.publish_exit() {
        let _ = output.send(&WorkerEvent::Exit {
            reason,
            exit_code: status.and_then(|status| status.code),
            signal: status.and_then(|status| status.signal),
            message,
        });
    }
}

fn pty_read_is_terminal_eof(runtime: &PtyRuntime, error: &std::io::Error) -> bool {
    if runtime.exit_status().ok().flatten().is_some() {
        return true;
    }
    #[cfg(unix)]
    {
        error.raw_os_error() == Some(libc::EIO)
    }
    #[cfg(windows)]
    {
        matches!(
            error.raw_os_error(),
            Some(code) if code == windows_sys::Win32::Foundation::ERROR_BROKEN_PIPE as i32
        )
    }
    #[cfg(not(any(unix, windows)))]
    {
        let _ = error;
        false
    }
}

fn spawn_child_watcher(runtime: Arc<PtyRuntime>, sender: Sender<InternalEvent>) {
    thread::spawn(move || loop {
        match runtime.exit_status() {
            Ok(Some(status)) => {
                let _ = sender.send(InternalEvent::ChildExited(status));
                return;
            }
            Ok(None) => thread::sleep(Duration::from_millis(50)),
            Err(_) => {
                let _ = sender.send(InternalEvent::ChildWaitFailed);
                return;
            }
        }
    });
}

#[cfg(windows)]
fn pty_kind() -> &'static str {
    "conpty"
}

#[cfg(not(windows))]
fn pty_kind() -> &'static str {
    "unix_pty"
}
