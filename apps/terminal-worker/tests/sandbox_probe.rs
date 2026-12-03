//! `--probe-sandbox` 的退出码契约：后端只缓存 0（支持）与 3（系统拒绝），其余都算这次没探出结论。

#![cfg(unix)]

use std::process::Command;

/// 探测自己没跑起来（这里是临时目录不可用）不能报成「系统拒绝」：后端会在整个进程里记住它，
/// 把之后的新会话都降成完全访问权限。
#[test]
fn a_probe_that_cannot_set_up_is_inconclusive_not_refused() {
    let output = Command::new(env!("CARGO_BIN_EXE_terminal-worker"))
        .arg("--probe-sandbox")
        .env("TMPDIR", "/nonexistent-cosir-probe-dir")
        .output()
        .expect("run probe");
    let code = output.status.code().expect("exit code");
    assert!(code != 0 && code != 3, "exit {code}");
    assert!(String::from_utf8_lossy(&output.stderr).contains("setup failed"));
}
