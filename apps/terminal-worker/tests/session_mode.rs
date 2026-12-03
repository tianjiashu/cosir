//! 会话模式的端到端收尾：经 stdio 帧驱动真实 worker 二进制。

#![cfg(unix)]

mod support;

use std::time::{Duration, Instant};

use serde_json::json;
use support::Worker;

fn shell() -> Worker {
    Worker::start(json!({
        "type": "start_session", "shell": ["/bin/sh"], "shell_kind": "sh", "cwd": "/", "integration": "off"
    }))
}

/// 被停下的会话与执行模式一样，在 `exit` 里带上 shell 被停下时的状态（协议：`stopped` 也带状态）。
/// 曾经的缺陷：清理时 portable_pty 的 `kill` 先回收了 shell，按 PID 观察报 ECHILD，状态丢失。
#[test]
fn shutdown_reports_how_the_shell_was_stopped() {
    let started = Instant::now();
    let mut worker = shell();
    assert_eq!(worker.next_event()["mode"], "session");
    worker.send(json!({"type": "shutdown"}));
    let events = worker.events();
    let exit = events.last().cloned().expect("exit");
    assert_eq!(
        events
            .iter()
            .filter(|event| event["type"] == "error")
            .count(),
        0,
        "{events:?}"
    );
    assert_eq!(exit["type"], "exit");
    assert_eq!(exit["reason"], "stopped");
    assert_eq!(exit["signal"], libc::SIGHUP, "{exit}");
    assert!(started.elapsed() < Duration::from_secs(5));
}

#[test]
fn a_shell_that_exits_on_its_own_reports_its_exit_code() {
    let mut worker = shell();
    assert_eq!(worker.next_event()["mode"], "session");
    worker.send(json!({"type": "write", "input": {"type": "raw", "data_base64": "ZXhpdCA3Cg=="}}));
    let exit = worker.events().pop().expect("exit");
    assert_eq!(
        exit,
        json!({"type": "exit", "reason": "exited", "exit_code": 7})
    );
}
