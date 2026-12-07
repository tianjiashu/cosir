//! 原生 OS 验证：必须在非嵌套受限执行环境运行，不能用 argv 快照代替隔离行为。
#![cfg(any(target_os = "macos", target_os = "linux"))]
use serde_json::{json, Value};
use std::io::{Read, Write};
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};

struct Fixture {
    _temp: tempfile::TempDir,
    workspace: PathBuf,
    outside: PathBuf,
    data: PathBuf,
    scratch: PathBuf,
}
impl Fixture {
    fn new() -> Self {
        // 不放在系统临时目录：macOS 上它是沙箱默认可写的用户临时目录（mktemp 要用），「工作区外」就不成立了。
        let temp = tempfile::tempdir_in("/tmp").unwrap();
        let root = temp.path().canonicalize().unwrap();
        for name in ["workspace", "outside", "data/scratch/one"] {
            std::fs::create_dir_all(root.join(name)).unwrap();
        }
        std::fs::write(root.join("data/secret"), "private-secret").unwrap();
        Self {
            workspace: root.join("workspace"),
            outside: root.join("outside"),
            data: root.join("data"),
            scratch: root.join("data/scratch/one"),
            _temp: temp,
        }
    }
    fn policy(&self, full: bool, network: bool, extra: bool) -> Value {
        let mut roots = vec![self.workspace.clone()];
        if extra {
            roots.push(self.outside.clone());
        }
        json!({"full_access":full, "network":network, "writable_roots":roots,"writable_exceptions":[self.scratch],
            "denied_read":[self.data], "readable_exceptions":[self.data.join("scratch")], "readonly_roots":[self.data]})
    }
    fn run(&self, script: &str, policy: Value) -> (String, Value) {
        self.run_until(script, policy, None)
    }
    /// 输出里出现 `stop_when` 时请 worker 停止命令（同后端的取消）。
    fn run_until(&self, script: &str, policy: Value, stop_when: Option<&str>) -> (String, Value) {
        // 临时目录变量同生产（`execute_terminal` 把它们指向会话临时目录）：不设就继承宿主的，
        // 用例结果随跑测试的机器变（Linux 上回落到只读的 /tmp）。
        let mut child = Command::new(env!("CARGO_BIN_EXE_terminal-worker"))
            .args(["--stdio", "--instance-id", "native-sandbox-test"])
            .env("TMPDIR", &self.scratch)
            .env("TMP", &self.scratch)
            .env("TEMP", &self.scratch)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .spawn()
            .unwrap();
        let mut input = child.stdin.take().unwrap();
        let mut send = |frame: Value| {
            let frame = serde_json::to_vec(&frame).unwrap();
            input
                .write_all(&(frame.len() as u32).to_be_bytes())
                .unwrap();
            input.write_all(&frame).unwrap();
        };
        send(
            json!({"type":"start_exec", "program":"/bin/sh", "args":["-c",script], "raw_args":false, "cwd":self.workspace, "policy":policy}),
        );
        let mut stop_when = stop_when;
        let mut reader = child.stdout.take().unwrap();
        let mut output = String::new();
        let exit = loop {
            let mut size = [0; 4];
            reader
                .read_exact(&mut size)
                .expect("worker closed before exit");
            let mut payload = vec![0; u32::from_be_bytes(size) as usize];
            reader.read_exact(&mut payload).unwrap();
            let event: Value = serde_json::from_slice(&payload).unwrap();
            if event["type"] == "output" {
                use base64::Engine;
                output.push_str(&String::from_utf8_lossy(
                    &base64::engine::general_purpose::STANDARD
                        .decode(event["data_base64"].as_str().unwrap())
                        .unwrap(),
                ));
                if stop_when.is_some_and(|marker| output.contains(marker)) {
                    stop_when = None;
                    send(json!({"type":"shutdown"}));
                }
            }
            if event["type"] == "exit" {
                break event;
            }
        };
        drop(input);
        assert!(child.wait().unwrap().success());
        (output, exit)
    }
}
fn shell(path: &Path) -> String {
    format!("'{}'", path.to_str().unwrap().replace('\'', "'\\''"))
}

#[test]
fn enforces_write_roots_and_per_command_extra_grants() {
    let f = Fixture::new();
    let script = format!(
        "printf local > local; printf external > {}",
        shell(&f.outside.join("file"))
    );
    let (_, exit) = f.run(&script, f.policy(false, false, false));
    assert_ne!(exit["exit_code"], 0, "{exit}");
    assert!(f.workspace.join("local").exists());
    assert!(!f.outside.join("file").exists());
    let (_, exit) = f.run(&script, f.policy(false, false, true));
    assert_eq!(exit["exit_code"], 0, "{exit}");
    let (_, exit) = f.run(&script, f.policy(true, true, false));
    assert_eq!(exit["exit_code"], 0, "{exit}");
}

#[test]
fn protects_control_data_while_restoring_only_scratch() {
    let f = Fixture::new();
    let (_, exit) = f.run(
        &format!("cat {}", shell(&f.data.join("secret"))),
        f.policy(false, false, true),
    );
    assert_ne!(exit["exit_code"], 0, "{exit}");
    let (_, exit) = f.run(
        &format!(
            "printf scratch > {}; cat {}",
            shell(&f.scratch.join("file")),
            shell(&f.scratch.join("file"))
        ),
        f.policy(false, false, true),
    );
    assert_eq!(exit["exit_code"], 0, "{exit}");
    let (_, exit) = f.run(
        &format!("mv {} {}", shell(&f.data), shell(&f.outside.join("moved"))),
        f.policy(false, false, true),
    );
    assert_ne!(exit["exit_code"], 0, "{exit}");
    assert!(f.data.join("secret").exists());
}

/// 只读例外（图片附件库）：能读、能复制进 scratch 处理，不能改原件，也不能从 scratch 建硬链接再改。
#[test]
fn read_only_exception_can_be_copied_into_scratch_but_not_changed() {
    let f = Fixture::new();
    let library = f.data.join("attachments");
    std::fs::create_dir_all(&library).unwrap();
    let original = library.join("original.png");
    std::fs::write(&original, "original").unwrap();
    let mut policy = f.policy(false, false, false);
    policy["readable_exceptions"] = json!([f.data.join("scratch"), library]);
    let copy = f.scratch.join("copy.png");

    let (output, exit) = f.run(
        &format!(
            "cat {orig}; cp {orig} {copy} && printf edited >> {copy}",
            orig = shell(&original),
            copy = shell(&copy)
        ),
        policy.clone(),
    );
    assert_eq!(exit["exit_code"], 0, "{exit}");
    assert!(output.contains("original"), "{output}");
    assert_eq!(std::fs::read_to_string(&copy).unwrap(), "originaledited");

    for script in [
        format!("printf forged >> {}", shell(&original)),
        format!(
            "ln {} {link} && printf forged >> {link}",
            shell(&original),
            link = shell(&f.scratch.join("link.png"))
        ),
    ] {
        let (_, exit) = f.run(&script, policy.clone());
        assert_ne!(exit["exit_code"], 0, "{script}: {exit}");
    }
    assert_eq!(std::fs::read_to_string(&original).unwrap(), "original");
    // 例外只放行附件库本身：同在数据根下的其他文件仍不可读。
    let (_, exit) = f.run(&format!("cat {}", shell(&f.data.join("secret"))), policy);
    assert_ne!(exit["exit_code"], 0, "{exit}");
}

#[test]
fn symlink_does_not_expand_writable_scope() {
    let f = Fixture::new();
    std::os::unix::fs::symlink(&f.outside, f.workspace.join("link")).unwrap();
    let (_, exit) = f.run("printf escape > link/file", f.policy(false, false, false));
    assert_ne!(exit["exit_code"], 0, "{exit}");
    assert!(!f.outside.join("file").exists());
}

#[test]
fn network_grant_preserves_filesystem_restrictions() {
    let f = Fixture::new();
    let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
    let port = listener.local_addr().unwrap().port();
    let script=format!("/usr/bin/python3 -c 'import socket; socket.create_connection((\"127.0.0.1\",{port}),2); print(\"connected\")'");
    let (_, exit) = f.run(&script, f.policy(false, false, false));
    assert_ne!(exit["exit_code"], 0, "{exit}");
    let (out, exit) = f.run(&script, f.policy(false, true, false));
    assert_eq!(exit["exit_code"], 0, "{exit}: {out}");
    assert!(out.contains("connected"));
    let (_, exit) = f.run(
        &format!("printf forbidden > {}", shell(&f.outside.join("file"))),
        f.policy(false, true, false),
    );
    assert_ne!(exit["exit_code"], 0, "{exit}");
    assert!(!f.outside.join("file").exists());
}

/// Linux 默认档有私有回环：命令自己起的服务能连到；宿主回环上的端口与外网都连不到
/// （网络命名空间隔开，宿主端口那一半也由 `network_grant_preserves_filesystem_restrictions` 守着）。
/// 带路径的 Unix socket 仍被拒。
#[cfg(target_os = "linux")]
#[test]
fn default_sandbox_has_only_a_private_loopback() {
    let f = Fixture::new();
    let host = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
    let host_port = host.local_addr().unwrap().port();
    let script = format!(
        "python3 -c '
import socket
s = socket.socket(); s.bind((\"127.0.0.1\", 0)); s.listen()
socket.create_connection(s.getsockname(), 2); print(\"private-ok\")
for target in [(\"127.0.0.1\", {host_port}), (\"1.1.1.1\", 80)]:
    try:
        socket.create_connection(target, 2); print(\"reached\", target)
    except OSError:
        pass
try:
    socket.socket(socket.AF_UNIX)
    print(\"unix-allowed\")
except OSError:
    pass
'"
    );
    let (output, exit) = f.run(&script, f.policy(false, false, false));
    assert_eq!(exit["exit_code"], 0, "{output} {exit}");
    assert!(output.contains("private-ok"), "{output}");
    assert!(!output.contains("reached"), "{output}");
    assert!(!output.contains("unix-allowed"), "{output}");
}

/// IPv6 一侧同理：沙箱内 `::1` 能起服务、能连到，宿主 `::1` 上的端口连不到。宿主内核没开 IPv6 时（如启动参数
/// `ipv6.disable=1`）没有可比的对象，跳过并在输出里说明；CI 的 Linux 跑机带 IPv6，会真正跑到。
#[cfg(target_os = "linux")]
#[test]
fn default_sandbox_private_loopback_covers_ipv6() {
    let Ok(host) = std::net::TcpListener::bind("[::1]:0") else {
        eprintln!("skipped: this host has no IPv6 loopback");
        return;
    };
    let host_port = host.local_addr().unwrap().port();
    let f = Fixture::new();
    let script = format!(
        "python3 -c '
import socket
s = socket.socket(socket.AF_INET6); s.bind((\"::1\", 0)); s.listen()
socket.create_connection(s.getsockname()[:2], 2); print(\"private-v6-ok\")
try:
    socket.create_connection((\"::1\", {host_port}), 2); print(\"reached-host\")
except OSError:
    pass
'"
    );
    let (output, exit) = f.run(&script, f.policy(false, false, false));
    assert_eq!(exit["exit_code"], 0, "{output} {exit}");
    assert!(output.contains("private-v6-ok"), "{output}");
    assert!(!output.contains("reached-host"), "{output}");
}

#[test]
fn ordinary_grants_inside_control_roots_do_not_become_write_exceptions() {
    let f = Fixture::new();
    let mut policy = f.policy(false, false, false);
    policy["writable_roots"] = json!([f.workspace, f.data]);
    let (_, exit) = f.run(
        &format!("printf changed > {}", shell(&f.data.join("secret"))),
        policy,
    );
    assert_ne!(exit["exit_code"], 0, "{exit}");
    assert_eq!(
        std::fs::read_to_string(f.data.join("secret")).unwrap(),
        "private-secret"
    );
}

#[test]
fn broad_parent_grant_cannot_rename_the_ancestor_of_control_code() {
    let f = Fixture::new();
    let control = f.outside.join("control/code");
    std::fs::create_dir_all(&control).unwrap();
    std::fs::write(control.join("program"), "trusted-code").unwrap();
    let mut policy = f.policy(false, false, true);
    policy["writable_roots"] = json!([f.workspace.parent().unwrap()]);
    policy["readonly_roots"] = json!([f.data, control]);
    let moved = f.workspace.parent().unwrap().join("moved");
    let (_, exit) = f.run(
        &format!("mv {} {}", shell(&f.outside), shell(&moved)),
        policy,
    );
    assert_ne!(exit["exit_code"], 0, "{exit}");
    assert_eq!(
        std::fs::read_to_string(control.join("program")).unwrap(),
        "trusted-code"
    );
    assert!(!moved.exists());
}

#[cfg(target_os = "linux")]
#[test]
fn socketpair_raw_cannot_be_converted_to_a_host_connected_datagram_socket() {
    let f = Fixture::new();
    for kind in ["SOCK_DGRAM", "SOCK_RAW"] {
        let script =
            format!("python3 -c 'import socket; socket.socketpair(socket.AF_UNIX, socket.{kind})'");
        let (_, exit) = f.run(&script, f.policy(false, true, false));
        assert_ne!(exit["exit_code"], 0, "{kind}: {exit}");
    }
    let (_, exit) = f.run(
        "python3 -c 'import socket; socket.socketpair(socket.AF_UNIX, socket.SOCK_STREAM)'",
        f.policy(false, true, false),
    );
    assert_eq!(exit["exit_code"], 0, "{exit}");
}

/// 禁读目录即使后端没有重复放进只读集合也不可写；升级授写 `/` 时控制目录与 Worker 自身仍只读。
#[test]
fn escalated_root_grant_keeps_control_roots_and_the_worker_read_only() {
    let f = Fixture::new();
    let control = f.outside.join("control");
    std::fs::create_dir_all(&control).unwrap();
    let control = control.canonicalize().unwrap();
    let mut policy = f.policy(false, true, false);
    policy["writable_roots"] = json!([f.workspace, "/"]);
    policy["readonly_roots"] = json!([control]);
    let (_, exit) = f.run(
        &format!("printf forged > {}", shell(&control.join("forged"))),
        policy.clone(),
    );
    assert_ne!(exit["exit_code"], 0, "{exit}");
    let (_, exit) = f.run(
        &format!("printf forged > {}", shell(&f.data.join("forged"))),
        policy.clone(),
    );
    assert_ne!(exit["exit_code"], 0, "{exit}");
    let worker = Path::new(env!("CARGO_BIN_EXE_terminal-worker"))
        .canonicalize()
        .unwrap();
    // touch 只改时间戳：即使规则失效也不会损坏被测二进制。
    let (_, exit) = f.run(&format!("touch {}", shell(&worker)), policy);
    assert_ne!(exit["exit_code"], 0, "{exit}");
    assert!(!control.join("forged").exists() && !f.data.join("forged").exists());
}

/// 沙箱升级（后端按 ``/`` 授写、开网络）：工作区外可写，系统数据仍读不到、写不进，scratch 照常可写。
#[test]
fn escalated_root_grant_keeps_control_data_denied() {
    let f = Fixture::new();
    let mut policy = f.policy(false, true, false);
    policy["writable_roots"] = json!([f.workspace, "/"]);
    let (_, exit) = f.run(
        &format!(
            "printf ok > {} && printf ok > {}",
            shell(&f.outside.join("escalated")),
            shell(&f.scratch.join("escalated"))
        ),
        policy.clone(),
    );
    assert_eq!(exit["exit_code"], 0, "{exit}");
    let (_, exit) = f.run(
        &format!("cat {}", shell(&f.data.join("secret"))),
        policy.clone(),
    );
    assert_ne!(exit["exit_code"], 0, "{exit}");
    let (_, exit) = f.run(
        &format!("printf forged > {}", shell(&f.data.join("forged"))),
        policy,
    );
    assert_ne!(exit["exit_code"], 0, "{exit}");
    assert!(!f.data.join("forged").exists());
}

#[cfg(target_os = "linux")]
#[test]
fn root_write_grant_does_not_restore_the_host_proc_mount() {
    let f = Fixture::new();
    let mut policy = f.policy(false, true, false);
    policy["writable_roots"] = json!(["/"]);
    let (_, exit) = f.run(
        &format!(
            "test ! -e /proc/{}/environ && printf ok > /dev/null",
            std::process::id()
        ),
        policy,
    );
    assert_eq!(exit["exit_code"], 0, "{exit}");
}

#[cfg(target_os = "linux")]
#[test]
fn raw_clone_cannot_create_a_nested_user_namespace() {
    let f = Fixture::new();
    let script = r#"python3 -c '
import ctypes, errno, os, platform
libc = ctypes.CDLL(None, use_errno=True)
nr = 56 if platform.machine() == "x86_64" else 220
pid = libc.syscall(nr, 0x10000000 | 17, 0, 0, 0, 0)
if pid == 0:
    os._exit(0)
if pid > 0:
    os.waitpid(pid, 0)
    raise SystemExit("nested user namespace unexpectedly allowed")
assert ctypes.get_errno() in (errno.EPERM, errno.ENOSPC, errno.EUSERS), ctypes.get_errno()
'"#;
    let (_, exit) = f.run(script, f.policy(false, true, false));
    assert_eq!(exit["exit_code"], 0, "{exit}");
}

/// macOS 的路径匹配按字符串：同一个受保护文件换大小写、经 firmlink 或硬链接访问都不能读到。
#[cfg(target_os = "macos")]
#[test]
fn macos_aliases_and_hard_links_cannot_reach_denied_data() {
    let f = Fixture::new();
    let secret = f.data.join("secret");
    let upper = f
        .data
        .parent()
        .unwrap()
        .join(f.data.file_name().unwrap().to_string_lossy().to_uppercase())
        .join("secret");
    let firmlink = Path::new("/System/Volumes/Data").join(secret.strip_prefix("/").unwrap());
    for alias in [&upper, &firmlink] {
        // 阳性对照：不加沙箱时这些别名确实读得到，用例才有意义。
        let (output, _) = f.run(
            &format!("cat {}", shell(alias)),
            f.policy(true, false, false),
        );
        assert!(
            output.contains("private-secret"),
            "alias {} is not an alias here",
            alias.display()
        );
        let (output, exit) = f.run(
            &format!("cat {}", shell(alias)),
            f.policy(false, false, false),
        );
        assert!(
            !output.contains("private-secret"),
            "read through {} leaked: {exit}",
            alias.display()
        );
    }
    let control = f.workspace.join("control-link-check");
    let (output, _) = f.run(
        &format!(
            "ln {} {} && cat {}",
            shell(&secret),
            shell(&control),
            shell(&control)
        ),
        f.policy(true, false, false),
    );
    assert!(
        output.contains("private-secret"),
        "hard links are not possible here"
    );
    std::fs::remove_file(&control).unwrap();
    let link = f.workspace.join("linked-secret");
    let (output, exit) = f.run(
        &format!(
            "ln {} {} && cat {}",
            shell(&secret),
            shell(&link),
            shell(&link)
        ),
        f.policy(false, false, false),
    );
    assert!(
        !output.contains("private-secret"),
        "hard link leaked: {exit}"
    );
}

/// 硬链接也不能借工作区里的另一个名字改写只读控制目录里的文件。
#[cfg(target_os = "macos")]
#[test]
fn macos_hard_link_cannot_write_into_read_only_control_files() {
    let f = Fixture::new();
    let control = f.outside.join("control");
    std::fs::create_dir_all(&control).unwrap();
    let control = control.canonicalize().unwrap();
    let target = control.join("program");
    std::fs::write(&target, "original").unwrap();
    let mut policy = f.policy(false, false, false);
    policy["readonly_roots"] = json!([control, f.data]);
    let link = f.workspace.join("program-link");
    let (_, exit) = f.run(
        &format!(
            "ln {} {} && printf forged >> {}",
            shell(&target),
            shell(&link),
            shell(&link)
        ),
        policy,
    );
    assert_ne!(exit["exit_code"], 0, "{exit}");
    assert_eq!(std::fs::read_to_string(&target).unwrap(), "original");
}

/// 默认档放行的系统服务：git、getconf 靠 dirhelper 解析用户临时目录。
#[cfg(target_os = "macos")]
#[test]
fn macos_default_services_resolve_the_user_temp_dir() {
    let f = Fixture::new();
    let (output, exit) = f.run(
        "getconf DARWIN_USER_TEMP_DIR",
        f.policy(false, false, false),
    );
    assert_eq!(exit["exit_code"], 0, "{output} {exit}");
    assert!(output.contains("/T/"), "{output}");
}

/// 按名字放行 Mach 服务：全名与前缀都生效，没放行的照旧拒绝。钥匙串服务默认档不放，正好做对照。
#[cfg(target_os = "macos")]
#[test]
fn macos_mach_service_grant_opens_only_named_services() {
    let f = Fixture::new();
    let script = "security list-keychains >/dev/null 2>&1 && echo reached";
    let (output, _) = f.run(script, f.policy(false, false, false));
    assert!(
        !output.contains("reached"),
        "keychain reachable without a grant"
    );
    for name in ["com.apple.SecurityServer", "com.apple.SecuritySer*"] {
        let mut policy = f.policy(false, false, false);
        policy["grants"] = json!({"mach_services":[name],"unix_sockets":[],"localhost":false,"apple_events":false});
        let (output, exit) = f.run(script, policy);
        assert!(
            output.contains("reached"),
            "grant {name} did not apply: {exit}"
        );
    }
}

/// 按路径放行 Unix socket：只有放行的那个能连，同目录的另一个仍被拒。
#[cfg(target_os = "macos")]
#[test]
fn macos_unix_socket_grant_reaches_only_the_granted_path() {
    let f = Fixture::new();
    // sun_path 只有 104 字节，测试用的临时目录太深，socket 放到 /tmp 下。
    let dir = tempfile::Builder::new()
        .prefix("cw")
        .tempdir_in("/tmp")
        .unwrap();
    let dir = dir.path().canonicalize().unwrap();
    let granted = dir.join("a.sock");
    let other = dir.join("b.sock");
    let _a = std::os::unix::net::UnixListener::bind(&granted).unwrap();
    let _b = std::os::unix::net::UnixListener::bind(&other).unwrap();
    let probe = |path: &Path| {
        format!("/usr/bin/python3 -c 'import socket; s=socket.socket(socket.AF_UNIX); s.connect(\"{}\"); print(\"connected\")'", path.display())
    };
    let (output, _) = f.run(&probe(&granted), f.policy(false, false, false));
    assert!(
        !output.contains("connected"),
        "socket reachable without a grant"
    );
    let mut policy = f.policy(false, false, false);
    policy["grants"] =
        json!({"mach_services":[],"unix_sockets":[granted],"localhost":false,"apple_events":false});
    let (output, exit) = f.run(&probe(&granted), policy);
    assert!(output.contains("connected"), "{output} {exit}");
    let mut policy = f.policy(false, false, false);
    policy["grants"] =
        json!({"mach_services":[],"unix_sockets":[granted],"localhost":false,"apple_events":false});
    let (output, _) = f.run(&probe(&other), policy);
    assert!(!output.contains("connected"), "ungranted socket reachable");
}

/// 放行 localhost 只开本机回环：本机端口能连，外网地址仍被拒。
#[cfg(target_os = "macos")]
#[test]
fn macos_localhost_grant_keeps_external_network_closed() {
    let f = Fixture::new();
    let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
    let port = listener.local_addr().unwrap().port();
    let connect = |host: &str, port: u16| {
        format!("/usr/bin/python3 -c 'import socket; socket.create_connection((\"{host}\",{port}),2); print(\"connected\")'")
    };
    let (output, _) = f.run(&connect("127.0.0.1", port), f.policy(false, false, false));
    assert!(
        !output.contains("connected"),
        "loopback reachable without a grant"
    );
    let grant = json!({"mach_services":[],"unix_sockets":[],"localhost":true,"apple_events":false});
    let mut policy = f.policy(false, false, false);
    policy["grants"] = grant.clone();
    let (output, exit) = f.run(&connect("127.0.0.1", port), policy);
    assert!(output.contains("connected"), "{output} {exit}");
    let mut policy = f.policy(false, false, false);
    policy["grants"] = grant;
    let (output, _) = f.run(&connect("1.1.1.1", 80), policy);
    assert!(
        !output.contains("connected"),
        "external network reachable via localhost grant"
    );
}

/// 默认档里日常脚本写法要能跑：写进程自己的输出、进程替换、临时文件（`TMPDIR` 即会话临时目录）、自己新开的 pty。
/// 它们不越出「工作区 + 本命令自己的东西」，被拒时模型只会去申请更宽的提权。
#[test]
fn everyday_idioms_run_in_the_default_sandbox() {
    let f = Fixture::new();
    for script in [
        "echo out > /dev/stdout",
        "echo err > /dev/stderr",
        "echo fd > /dev/fd/2",
        "echo tee | tee /dev/stderr > /dev/null",
        "bash -c 'echo sub | tee >(cat > /dev/null) > /dev/null'",
        "f=$(mktemp) && printf x > \"$f\" && rm \"$f\"",
        "d=$(mktemp -d) && rmdir \"$d\"",
        "python3 -c 'import os, pty; m, s = pty.openpty(); os.write(s, b\"p\"); assert os.read(m, 1) == b\"p\"'",
    ] {
        let (output, exit) = f.run(script, f.policy(false, false, false));
        assert_eq!(exit["exit_code"], 0, "{script}: {output} {exit}");
    }
}

/// 停止沙箱命令时它自己的收尾有宽限：只处理 HUP 的在 HUP 段收尾，忽略 HUP、处理 TERM 的在 TERM 段收尾。
/// Linux 上拉起的是 bwrap 外壳，信号要发进它的 PID namespace，发给外壳会让整个命名空间被直接杀掉。
#[test]
fn stopping_a_sandboxed_command_leaves_room_for_its_cleanup() {
    let f = Fixture::new();
    for (name, traps) in [
        ("hup", "trap 'sleep 0.2; echo done > hup; exit 0' HUP"),
        (
            "term",
            "trap '' HUP; trap 'sleep 0.2; echo done > term; exit 0' TERM",
        ),
    ] {
        let script = format!("{traps}; echo ready; while :; do sleep 0.05; done");
        let (output, exit) = f.run_until(&script, f.policy(false, false, false), Some("ready"));
        assert_eq!(exit["reason"], "stopped", "{name}: {output} {exit}");
        assert_eq!(
            std::fs::read_to_string(f.workspace.join(name))
                .ok()
                .as_deref(),
            Some("done\n"),
            "{name} cleanup was cut short: {exit}"
        );
    }
}

/// 停止忽略 HUP/TERM 的沙箱命令时，宽限到点后连同它起的进程一个不剩；Linux 上另起会话（setsid）的
/// 也逃不出 PID namespace。macOS 按进程组收尾、不承诺回收脱组进程，那一项只在 Linux 测。
#[test]
fn stopping_a_sandboxed_command_leaves_no_process_behind() {
    let f = Fixture::new();
    let tag = format!("cosir-stop-{}", std::process::id());
    let stubborn = "import signal, time\nsignal.signal(signal.SIGHUP, signal.SIG_IGN)\nsignal.signal(signal.SIGTERM, signal.SIG_IGN)\ntime.sleep(60)";
    let escapee = if cfg!(target_os = "linux") {
        format!("python3 -c 'import os, time; os.setsid(); time.sleep(60)' {tag} &")
    } else {
        String::new()
    };
    let script = format!(
        "trap '' HUP TERM; python3 -c '{stubborn}' {tag} & {escapee} sleep 0.3; echo ready; wait"
    );
    let (output, exit) = f.run_until(&script, f.policy(false, false, false), Some("ready"));
    assert_eq!(exit["reason"], "stopped", "{output} {exit}");
    let survivors = Command::new("pgrep").args(["-f", &tag]).output().unwrap();
    assert!(
        survivors.stdout.is_empty(),
        "survivors: {}",
        String::from_utf8_lossy(&survivors.stdout)
    );
}

/// 经 /dev/fd 只能沿用已有 fd 的访问模式：只读打开的文件不能借它写入。
#[test]
fn dev_fd_cannot_upgrade_a_read_only_descriptor() {
    let f = Fixture::new();
    let target = f.outside.join("file");
    std::fs::write(&target, "original").unwrap();
    let (_, exit) = f.run(
        &format!("exec 3< {}; printf changed > /dev/fd/3", shell(&target)),
        f.policy(false, false, false),
    );
    assert_ne!(exit["exit_code"], 0, "{exit}");
    assert_eq!(std::fs::read_to_string(&target).unwrap(), "original");
}

/// 沙箱外已有的终端（用户的终端、交互会话）不能被打开，`/` 可写的提权也不行：读它能偷到按键，写它能伪造显示。
#[test]
fn foreign_terminals_cannot_be_opened() {
    let f = Fixture::new();
    let (mut master, mut slave) = (0, 0);
    assert_eq!(
        unsafe {
            libc::openpty(
                &mut master,
                &mut slave,
                std::ptr::null_mut(),
                std::ptr::null_mut(),
                std::ptr::null_mut(),
            )
        },
        0
    );
    let name = unsafe { std::ffi::CStr::from_ptr(libc::ttyname(slave)) }
        .to_str()
        .unwrap()
        .to_owned();
    let mut escalated = f.policy(false, true, false);
    escalated["writable_roots"] = json!(["/"]);
    for policy in [f.policy(false, false, false), escalated] {
        for (mode, redirect) in [("read", "<"), ("write", ">")] {
            let (output, _) = f.run(
                &format!("exec 3{redirect} '{name}' && echo opened"),
                policy.clone(),
            );
            assert!(
                !output.contains("opened"),
                "{mode} {name} {policy}: {output}"
            );
        }
    }
    unsafe {
        libc::close(slave);
        libc::close(master);
    }
}

/// 命令没有控制终端：/dev/tty 要报出真实原因，而不是像沙箱拦截，免得模型为它申请提权。
#[cfg(target_os = "macos")]
#[test]
fn macos_dev_tty_reports_the_missing_terminal_not_a_denial() {
    let f = Fixture::new();
    let (output, exit) = f.run("echo x > /dev/tty", f.policy(false, false, false));
    assert_ne!(exit["exit_code"], 0, "{exit}");
    assert!(!output.contains("not permitted"), "{output}");
}
