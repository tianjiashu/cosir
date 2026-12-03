//! 执行模式的端到端协议：经 stdio 帧驱动真实 worker 二进制（握手、输出、退出、停止、启动失败）。

#![cfg(unix)]

mod support;

use std::time::{Duration, Instant};

use serde_json::{json, Value};
use support::{output, Worker};

fn exec(script: &str) -> Value {
    json!({"type": "start_exec", "policy": {"full_access":true,"network":true,"writable_roots":[],"writable_exceptions":[],"denied_read":[],"readable_exceptions":[],"readonly_roots":[]}, "program": "/bin/sh", "args": ["-c", script], "raw_args": false, "cwd": "/"})
}

#[test]
fn runs_a_command_and_reports_handshake_output_and_exit() {
    let mut worker = Worker::start(exec("echo hello; exit 4"));
    let events = worker.events();
    assert_eq!(events[0]["type"], "handshake");
    assert_eq!(events[0]["mode"], "exec");
    assert!(events[0].get("pty_kind").is_none());
    assert_eq!(output(&events), "hello\n");
    assert_eq!(
        events.last().unwrap(),
        &json!({"type": "exit", "reason": "exited", "exit_code": 4})
    );
}

#[test]
fn shutdown_stops_the_running_command() {
    let started = Instant::now();
    let mut worker = Worker::start(exec("echo ready; exec sleep 30"));
    assert_eq!(worker.next_event()["type"], "handshake");
    assert_eq!(output(&[worker.next_event()]), "ready\n");
    worker.send(json!({"type": "shutdown"}));
    let events = worker.events();
    // sleep 收到 HUP 即退出，不用等满宽限期。
    assert_eq!(
        events.last().unwrap(),
        &json!({"type": "exit", "reason": "stopped", "signal": libc::SIGHUP})
    );
    assert!(started.elapsed() < Duration::from_secs(5));
}

#[test]
fn closing_stdin_stops_the_command_like_a_killed_backend() {
    let mut worker = Worker::start(exec("echo ready; exec sleep 30"));
    assert_eq!(worker.next_event()["type"], "handshake");
    assert_eq!(output(&[worker.next_event()]), "ready\n");
    drop(worker.stdin.take());
    let events = worker.events();
    assert_eq!(events.last().unwrap()["type"], "exit");
    assert_eq!(events.last().unwrap()["reason"], "stopped");
}

/// 命令先自己结束、停止请求后到：结局仍是命令自己的退出，停止不改写它。留下一个忽略 HUP / TERM 的
/// 进程，让 worker 在清理宽限期里还活着，停止请求才能在命令退出之后、`exit` 之前到达。
#[test]
fn a_stop_that_arrives_after_the_command_exited_keeps_the_exit() {
    let mut worker = Worker::start(exec("(trap '' HUP TERM; exec sleep 5) & echo done"));
    assert_eq!(worker.next_event()["type"], "handshake");
    assert_eq!(output(&[worker.next_event()]), "done\n");
    std::thread::sleep(Duration::from_millis(100));
    worker.send(json!({"type": "shutdown"}));
    let events = worker.events();
    assert_eq!(
        events.last().unwrap(),
        &json!({"type": "exit", "reason": "exited", "exit_code": 0})
    );
}

#[test]
fn input_frames_are_rejected_without_stopping_the_command() {
    let mut worker = Worker::start(exec("sleep 0.3; echo done"));
    assert_eq!(worker.next_event()["type"], "handshake");
    worker.send(json!({"type": "write", "input": {"type": "prefill", "text": "x"}}));
    let events = worker.events();
    assert!(events
        .iter()
        .any(|event| event["type"] == "error" && event["code"] == "input_rejected"));
    assert_eq!(output(&events), "done\n");
    assert_eq!(
        events.last().unwrap(),
        &json!({"type": "exit", "reason": "exited", "exit_code": 0})
    );
}

#[test]
fn a_command_that_cannot_start_is_reported_after_the_handshake() {
    let mut worker = Worker::start(json!({
        "type": "start_exec", "policy": {"full_access":true,"network":true,"writable_roots":[],"writable_exceptions":[],"denied_read":[],"readable_exceptions":[],"readonly_roots":[]}, "program": "/no/such/program", "args": [], "raw_args": false, "cwd": "/"
    }));
    let events = worker.events();
    assert_eq!(events[0]["mode"], "exec");
    assert_eq!(events[1]["type"], "exit");
    assert_eq!(events[1]["reason"], "start_failed");
    assert!(events[1]["message"].as_str().is_some_and(|m| !m.is_empty()));
    assert_eq!(events.len(), 2);
}

/// 结构不合法的控制帧终止命令，exit 的 message 带上 serde 指出的原因（Python 侧协议缺陷的唯一线索）。
#[test]
fn a_malformed_control_frame_names_the_bad_field() {
    let mut worker = Worker::start(exec("echo ready; exec sleep 30"));
    assert_eq!(worker.next_event()["type"], "handshake");
    assert_eq!(output(&[worker.next_event()]), "ready\n");
    worker.send(json!({"type": "resize", "rows": "tall", "cols": 80}));
    let events = worker.events();
    let exit = events.last().unwrap();
    assert_eq!(exit["reason"], "failed");
    let message = exit["message"].as_str().unwrap();
    assert!(
        message.contains("invalid control frame payload") && message.contains("invalid type"),
        "{message}"
    );
}
