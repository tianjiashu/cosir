//! 执行模式：跑一条一次性命令。管道、无 stdin、无 PTY；命令结束时清理它留下的进程，读完输出、
//! 上报 `exit` 后 worker 退出。
//!
//! 结束顺序由共用主循环（`worker::drive`）决定，本模式只提供：命令退出只观察、不回收（`exit_watch`），
//! 清理按沙箱层声明的归属（`containment`），清理之后才回收（POSIX 上回收之后 PID 可能被复用，清理就会认错进程）。
//! 有进程脱离进程组还握着管道时，输出等到排空时限为止。

use anyhow::Context;
use std::io::{self, Read};
use std::process::{Child, Stdio};
use std::sync::mpsc::{self, Sender};
use std::thread;

use base64::engine::general_purpose::STANDARD as BASE64;
use base64::Engine;

use crate::process::containment::Containment;
use crate::process::exit_watch::ChildExit;
use crate::protocol::frame_writer::SharedFrameWriter;
use crate::protocol::{ControlFrame, ExitReason, WorkerEvent, MAX_OUTPUT_CHUNK_BYTES};
use crate::worker::drive::{drive, DriveEvent, FrameOutcome, Mode};
use crate::worker::spawn_control_reader;

pub fn run(
    instance_id: String,
    output: SharedFrameWriter,
    program: String,
    args: Vec<String>,
    raw_args: bool,
    cwd: String,
    policy: crate::sandbox::ExecutionPolicy,
) -> anyhow::Result<()> {
    // 先握手再启动：启动失败（找不到程序、cwd 不存在）是这条命令的结果，要经已确认身份的连接
    // 报给后端，而不是让后端以为 worker 本身起不来。
    output.send(&WorkerEvent::Handshake {
        instance_id,
        pid: std::process::id(),
        mode: "exec",
        pty: None,
    })?;
    let (child, containment, reader) = match spawn(&program, &args, raw_args, &cwd, &policy) {
        Ok(spawned) => spawned,
        Err(error) => {
            output.send(&WorkerEvent::Exit {
                reason: ExitReason::StartFailed,
                exit_code: None,
                signal: None,
                message: Some(format!("{error:#}")),
            })?;
            return Ok(());
        }
    };

    let (events_tx, events_rx) = mpsc::channel();
    spawn_control_reader(events_tx.clone());
    spawn_output_reader(reader, output.clone(), events_tx.clone());
    let reaper = spawn_child_watcher(child, events_tx);
    drive(
        ExecMode {
            containment,
            reaper,
        },
        &output,
        &events_rx,
    );
    Ok(())
}

/// 启动命令并按沙箱层声明的边界建立进程归属。
fn spawn(
    program: &str,
    args: &[String],
    raw_args: bool,
    cwd: &str,
    policy: &crate::sandbox::ExecutionPolicy,
) -> anyhow::Result<(Child, Containment, io::PipeReader)> {
    let crate::sandbox::SandboxCommand {
        mut command,
        boundary,
    } = crate::sandbox::command(program, if policy.full_access { &[] } else { args }, policy)?;
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        if raw_args {
            for arg in args {
                command.raw_arg(arg);
            }
        } else {
            command.args(args);
        }
        command.creation_flags(windows_sys::Win32::System::Threading::CREATE_NO_WINDOW);
    }
    #[cfg(not(windows))]
    {
        if raw_args {
            anyhow::bail!("raw_args is only meaningful on Windows");
        }
        if policy.full_access {
            command.args(args);
        }
    }
    #[cfg(unix)]
    {
        use std::os::unix::process::CommandExt;
        command.process_group(0);
    }
    // stdin 必须置空：继承下来的是 worker 的控制帧管道。stdout 与 stderr 接到同一根管道，保留
    // 两者交错的先后顺序。
    let (reader, writer) = io::pipe()?;
    command
        .current_dir(cwd)
        .stdin(Stdio::null())
        .stdout(writer.try_clone()?)
        .stderr(writer);
    // 程序或工作目录找不到时系统只报 ENOENT，不说是谁：补上两者，失败原因原样交给 Agent。
    let mut child = command
        .spawn()
        .with_context(|| format!("could not start {program} in {cwd}"))?;
    // `Command` 还握着管道写端的副本：不放掉，命令结束后读端永远等不到 EOF。
    drop(command);
    match Containment::for_exec(&child, boundary) {
        Ok(containment) => Ok((child, containment, reader)),
        Err(error) => {
            let _ = child.kill();
            let _ = child.wait();
            Err(error)
        }
    }
}

/// 执行模式在主循环里的钩子。停止请求只清理不回收：观察线程正阻塞在 `waitid` 上，抢先回收会让它
/// 拿不到退出状态；回收等主循环观察到退出、清理之后（`reap`）。
struct ExecMode {
    containment: Containment,
    /// POSIX 上由这里回收；Windows 由观察线程按句柄等待并回收（`None`）。
    reaper: Option<Child>,
}

impl Mode for ExecMode {
    const CHILD: &'static str = "command";

    fn on_frame(&mut self, frame: ControlFrame, output: &SharedFrameWriter) -> FrameOutcome {
        let (code, message) = match frame {
            ControlFrame::Write { .. } => ("input_rejected", "exec mode has no stdin"),
            // 主循环只把写入与调整尺寸交给模式。
            _ => ("resize_rejected", "exec mode has no terminal"),
        };
        let _ = output.send(&WorkerEvent::Error {
            code,
            message: Some(message.into()),
        });
        FrameOutcome::Handled
    }

    fn terminate(&mut self) -> anyhow::Result<Option<ChildExit>> {
        self.containment.terminate().map(|()| None)
    }

    fn reap(&mut self) {
        if let Some(mut child) = self.reaper.take() {
            let _ = child.wait();
        }
    }
}

fn spawn_output_reader(
    mut reader: io::PipeReader,
    output: SharedFrameWriter,
    sender: Sender<DriveEvent>,
) {
    thread::spawn(move || {
        let mut buffer = vec![0_u8; MAX_OUTPUT_CHUNK_BYTES];
        loop {
            match reader.read(&mut buffer) {
                Ok(0) => {
                    let _ = sender.send(DriveEvent::OutputEof);
                    return;
                }
                // 管道读错不改变命令的结局（结局只看命令退出），仍按输出结束处理；原因写 stderr 供排查。
                Err(error) => {
                    eprintln!("terminal command output read failed: {error}");
                    let _ = sender.send(DriveEvent::OutputEof);
                    return;
                }
                Ok(size) => {
                    if output
                        .send(&WorkerEvent::Output {
                            data_base64: BASE64.encode(&buffer[..size]),
                        })
                        .is_err()
                    {
                        let _ = sender.send(DriveEvent::BackendOutputFailed);
                        return;
                    }
                }
            }
        }
    });
}

/// POSIX：观察线程只等退出、不回收，`Child` 交回 drive 在清理之后回收（返回 `Some`）。
#[cfg(unix)]
fn spawn_child_watcher(child: Child, sender: Sender<DriveEvent>) -> Option<Child> {
    let pid = child.id();
    thread::spawn(move || {
        let event = match crate::process::exit_watch::wait_exit(pid) {
            Ok(status) => DriveEvent::ChildExited(status),
            Err(error) => DriveEvent::ChildWaitFailed(error.to_string()),
        };
        let _ = sender.send(event);
    });
    Some(child)
}

/// Windows：按句柄等待并回收，没有 PID 复用问题，drive 不再持有 `Child`（返回 `None`）。
#[cfg(not(unix))]
fn spawn_child_watcher(mut child: Child, sender: Sender<DriveEvent>) -> Option<Child> {
    thread::spawn(move || {
        let event = match child.wait() {
            Ok(status) => DriveEvent::ChildExited(status.into()),
            Err(error) => DriveEvent::ChildWaitFailed(error.to_string()),
        };
        let _ = sender.send(event);
    });
    None
}

#[cfg(all(test, unix))]
mod tests {
    fn full_policy() -> crate::sandbox::ExecutionPolicy {
        serde_json::from_value(serde_json::json!({"full_access":true,"network":true,"writable_roots":[],"writable_exceptions":[],"denied_read":[],"readable_exceptions":[],"readonly_roots":[]})).unwrap()
    }
    use super::spawn;
    use crate::process::exit_watch::{wait_exit, ChildExit};
    use std::io::Read;
    use std::time::{Duration, Instant};

    fn alive(pid: libc::pid_t) -> bool {
        unsafe { libc::kill(pid, 0) == 0 }
    }

    /// 与 drive 同一顺序：观察退出 → 清理 → 回收。
    fn run_to_end(script: &str) -> (String, ChildExit, std::time::Duration) {
        let started = Instant::now();
        let (mut child, mut containment, mut reader) = spawn(
            "/bin/sh",
            &["-c".into(), script.into()],
            false,
            "/",
            &full_policy(),
        )
        .expect("spawn");
        let status = wait_exit(child.id()).expect("wait");
        containment.terminate().expect("cleanup");
        child.wait().expect("reap");
        let mut output = String::new();
        reader.read_to_string(&mut output).expect("read");
        (output, status, started.elapsed())
    }

    #[test]
    fn merges_stdout_and_stderr_and_reports_the_exit_code() {
        let (output, status, _) = run_to_end("echo out; echo err >&2; echo out2; exit 3");
        assert_eq!(output, "out\nerr\nout2\n");
        assert_eq!(
            status,
            ChildExit {
                code: Some(3),
                signal: None
            }
        );
    }

    #[test]
    fn stdin_is_empty_instead_of_the_control_pipe() {
        let (output, status, elapsed) = run_to_end("cat; echo done");
        assert_eq!(output, "done\n");
        assert_eq!(status.code, Some(0));
        assert!(
            elapsed < Duration::from_secs(2),
            "cat waited for input: {elapsed:?}"
        );
    }

    #[test]
    fn processes_left_behind_are_cleaned_and_release_the_pipe() {
        let (output, _, elapsed) =
            run_to_end("sleep 30 & a=$!; nohup sleep 30 >/dev/null 2>&1 & b=$!; echo \"$a $b\"");
        let pids: Vec<libc::pid_t> = output
            .split_whitespace()
            .map(|pid| pid.parse().expect("pid"))
            .collect();
        assert_eq!(pids.len(), 2);
        // 第一个 sleep 握着输出管道：清理之后读端才能读到 EOF，所以能读完就说明已被结束。
        assert!(
            elapsed < Duration::from_secs(3),
            "pipe held open: {elapsed:?}"
        );
        let deadline = Instant::now() + Duration::from_secs(3);
        while pids.iter().any(|pid| alive(*pid)) && Instant::now() < deadline {
            std::thread::sleep(Duration::from_millis(20));
        }
        assert!(
            !pids.iter().any(|pid| alive(*pid)),
            "left-behind processes survived"
        );
    }

    #[test]
    fn a_signaled_command_reports_the_signal() {
        let (_, status, _) = run_to_end("kill -TERM $$");
        assert_eq!(
            status,
            ChildExit {
                code: None,
                signal: Some(libc::SIGTERM)
            }
        );
    }

    /// 极快结束的命令在建立进程归属时已是僵尸：归属不读首进程身份，照常建立并能清理。
    #[test]
    fn a_command_that_already_exited_still_gets_contained() {
        let mut child = std::process::Command::new("/usr/bin/true")
            .spawn()
            .expect("spawn");
        let status = wait_exit(child.id()).expect("wait");
        std::thread::sleep(Duration::from_millis(50));
        let mut containment =
            super::Containment::for_exec(&child, crate::process::containment::ExecBoundary::ProcessGroup)
                .expect("contain a zombie leader");
        containment.terminate().expect("cleanup");
        child.wait().expect("reap");
        assert_eq!(status.code, Some(0));
    }

    #[test]
    fn spawn_failure_is_an_error_not_a_panic() {
        assert!(spawn("/no/such/program", &[], false, "/", &full_policy()).is_err());
        assert!(spawn("/bin/sh", &[], true, "/", &full_policy()).is_err());
    }
}
