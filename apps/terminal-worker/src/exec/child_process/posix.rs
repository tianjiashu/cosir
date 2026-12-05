//! POSIX：命令以新进程组启动（进程归属按组认），退出只观察、不回收。

use std::os::unix::process::CommandExt;
use std::process::{Child, Command};
use std::sync::mpsc::Sender;
use std::thread;

use crate::worker::drive::DriveEvent;

/// 补齐沙箱层没有放进去的参数并让命令另起进程组。`raw_args`（原文传参）只对 Windows 有意义，这里拒绝；
/// 完全访问权限时沙箱层没有放参数（见 `exec::spawn`），由这里放。
pub fn configure_launch(
    command: &mut Command,
    args: &[String],
    raw_args: bool,
    full_access: bool,
) -> anyhow::Result<()> {
    if raw_args {
        anyhow::bail!("raw_args is only meaningful on Windows");
    }
    if full_access {
        command.args(args);
    }
    command.process_group(0);
    Ok(())
}

/// 观察线程只等退出、不回收，`Child` 交回 drive 在清理之后回收（返回 `Some`）。
pub fn watch_exit(child: Child, sender: Sender<DriveEvent>) -> Option<Child> {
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

#[cfg(test)]
mod tests {
    fn full_policy() -> crate::sandbox::ExecutionPolicy {
        serde_json::from_value(serde_json::json!({"full_access":true,"network":true,"writable_roots":[],"writable_exceptions":[],"denied_read":[],"readable_exceptions":[],"readonly_roots":[]})).unwrap()
    }
    use crate::exec::spawn;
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
        let mut containment = crate::process::containment::Containment::for_exec(
            &child,
            crate::process::containment::ExecBoundary::ProcessGroup,
        )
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
