//! 端到端测试的共用工具：经 stdio 帧驱动真实 worker 二进制。

#![allow(dead_code)]

use std::io::{Read, Write};
use std::process::{Child, ChildStdin, ChildStdout, Command, Stdio};

use base64::engine::general_purpose::STANDARD as BASE64;
use base64::Engine;
use serde_json::Value;

pub struct Worker {
    child: Child,
    pub stdin: Option<ChildStdin>,
    stdout: ChildStdout,
}

impl Worker {
    pub fn start(frame: Value) -> Self {
        let mut child = Command::new(env!("CARGO_BIN_EXE_terminal-worker"))
            .args(["--stdio", "--instance-id", "exec-test"])
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .spawn()
            .expect("spawn worker");
        let stdin = child.stdin.take();
        let stdout = child.stdout.take().expect("stdout");
        let mut worker = Self {
            child,
            stdin,
            stdout,
        };
        worker.send(frame);
        worker
    }

    pub fn send(&mut self, frame: Value) {
        let payload = serde_json::to_vec(&frame).unwrap();
        let stdin = self.stdin.as_mut().expect("stdin open");
        stdin
            .write_all(&(payload.len() as u32).to_be_bytes())
            .unwrap();
        stdin.write_all(&payload).unwrap();
        stdin.flush().unwrap();
    }

    /// 读到 worker 关闭 stdout 为止。
    pub fn events(&mut self) -> Vec<Value> {
        let mut events = Vec::new();
        let mut header = [0_u8; 4];
        while self.stdout.read_exact(&mut header).is_ok() {
            let mut payload = vec![0_u8; u32::from_be_bytes(header) as usize];
            self.stdout.read_exact(&mut payload).unwrap();
            events.push(serde_json::from_slice(&payload).unwrap());
        }
        events
    }

    pub fn next_event(&mut self) -> Value {
        let mut header = [0_u8; 4];
        self.stdout.read_exact(&mut header).unwrap();
        let mut payload = vec![0_u8; u32::from_be_bytes(header) as usize];
        self.stdout.read_exact(&mut payload).unwrap();
        serde_json::from_slice(&payload).unwrap()
    }
}

impl Drop for Worker {
    fn drop(&mut self) {
        drop(self.stdin.take());
        let _ = self.child.wait();
    }
}

pub fn output(events: &[Value]) -> String {
    events
        .iter()
        .filter(|event| event["type"] == "output")
        .map(|event| {
            String::from_utf8(
                BASE64
                    .decode(event["data_base64"].as_str().unwrap())
                    .unwrap(),
            )
            .unwrap()
        })
        .collect()
}
