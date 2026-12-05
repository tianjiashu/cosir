use super::grants::SandboxGrants;
use super::ExecutionPolicy;
use std::path::{Path, PathBuf};
use std::process::Command;

/// Seatbelt 规则写得出 Mach 服务、socket、回环与 Apple Events 的放行（见 `sandbox::GRANTS_ENFORCEABLE`）。
pub(super) const GRANTS_ENFORCEABLE: bool = true;

/// 不联网的命令有没有自己的回环：没有。Seatbelt 只拦网络操作、不另建网络栈，命令碰到的 localhost 就是宿主机
/// 的回环；不联网时它被规则拦下，用户在系统级放行 localhost 后连的是宿主机上的服务。
/// Worker 运行时不读它：这是给后端的平台声明（后端契约测试按名字解析本文件）。
#[allow(dead_code)]
pub(super) const PRIVATE_LOOPBACK: bool = false;

/// `sandbox-exec` 原地 exec 成命令，拉起的就是命令本身：按它的进程组认成员。
pub(super) const BOUNDARY: crate::process::containment::ExecBoundary =
    crate::process::containment::ExecBoundary::ProcessGroup;

fn quoted(path: &Path) -> anyhow::Result<String> {
    let value = path
        .to_str()
        .ok_or_else(|| anyhow::anyhow!("sandbox path must be UTF-8"))?;
    Ok(serde_json::to_string(value)?)
}

/// 别人的终端（用户的终端、交互会话的 slave tty）：宽泛的读写域都扣掉它，只有沙箱内自己新开的 pty 由基础规则
/// 凭内核扩展放行。读它能偷到按键，写它能伪造显示，`/` 可写的提权也不例外。
const FOREIGN_TERMINALS: &str = r#"(require-not (regex #"^/dev/ttys[0-9]+$"))"#;

/// 系统分给本用户的临时目录（`/var/folders/…/T`）。macOS 的 `mktemp`、Foundation 按它建临时文件、不看
/// `TMPDIR`，所以 TMPDIR 指向会话 scratch 也拦不住它们去这里；不放行的话用户仓库里的脚本只能靠提权跑。
/// 这是 Worker 自己认定的平台事实（同 `read_only_paths` 里的 Worker 路径），后端不必知道。
fn user_temp_dir() -> anyhow::Result<PathBuf> {
    let mut buffer = vec![0u8; libc::PATH_MAX as usize];
    let size = unsafe {
        libc::confstr(
            libc::_CS_DARWIN_USER_TEMP_DIR,
            buffer.as_mut_ptr().cast(),
            buffer.len(),
        )
    };
    anyhow::ensure!(
        size > 0 && size <= buffer.len(),
        "cannot resolve the user temp directory: {}",
        std::io::Error::last_os_error()
    );
    let path = std::ffi::CStr::from_bytes_until_nul(&buffer)?.to_str()?;
    Ok(Path::new(path).canonicalize()?)
}

fn subtree(path: &Path) -> anyhow::Result<String> {
    let path = quoted(path)?;
    Ok(format!("(require-any (literal {path}) (subpath {path}))"))
}

pub fn profile(policy: &ExecutionPolicy) -> anyhow::Result<String> {
    let mut text = include_str!("macos-base.sbpl").to_owned();
    // 每条 allow 都减去拒绝集合；不使用后加宽泛 allow 覆盖先前 deny 的策略。
    let read_exclusions = policy
        .denied_read
        .iter()
        .map(|path| {
            let exceptions = policy
                .readable_exceptions
                .iter()
                .filter(|p| p.starts_with(path))
                .map(|p| subtree(p))
                .collect::<anyhow::Result<Vec<_>>>()?;
            let region = subtree(path)?;
            Ok(if exceptions.is_empty() {
                format!("(require-not {region})")
            } else {
                format!(
                    "(require-not (require-all {region} (require-not (require-any {}))))",
                    exceptions.join(" ")
                )
            })
        })
        .collect::<anyhow::Result<Vec<_>>>()?;
    text.push_str(&format!(
        "\n(allow file-read* (require-all (subpath \"/\") {FOREIGN_TERMINALS} {}))\n",
        read_exclusions.join(" ")
    ));
    let read_only = policy.read_only_paths()?;
    for root in policy.writable_roots.iter().chain([&user_temp_dir()?]) {
        let exclusions = read_only
            .iter()
            .map(|p| Ok(format!("(require-not {})", subtree(p)?)))
            .collect::<anyhow::Result<Vec<String>>>()?;
        text.push_str(&format!(
            "(allow file-write* (require-all {} {FOREIGN_TERMINALS} {}))\n",
            subtree(root)?,
            exclusions.join(" ")
        ));
    }
    for root in &policy.writable_exceptions {
        text.push_str(&format!("(allow file-write* {})\n", subtree(root)?));
    }
    // 防止通过改名保护路径的祖先，或者只读 fd 的特殊 fcntl 写入绕过路径规则。
    for protected in &read_only {
        for path in protected.ancestors().filter(|p| p.parent().is_some()) {
            text.push_str(&format!(
                "(deny file-write-unlink (literal {}))\n",
                quoted(path)?
            ));
        }
    }
    text.push_str("(deny system-fcntl (fcntl-command 80) (fcntl-command 110))\n");
    text.push_str(&grant_rules(&policy.grants)?);
    if policy.network {
        text.push_str("(allow network-outbound (remote ip))\n(allow network-inbound network-bind (local ip))\n");
        text.push_str(include_str!("macos-network.sbpl"));
    }
    Ok(text)
}

/// 用户放行只加 allow，不碰文件规则：它们与上面的写入扣除、unlink 拒绝操作不重叠，放在哪里都不改变文件边界。
fn grant_rules(grants: &SandboxGrants) -> anyhow::Result<String> {
    let mut text = String::new();
    for name in &grants.mach_services {
        let rule = match name.strip_suffix('*') {
            Some(prefix) => format!("(global-name-prefix {})", serde_json::to_string(prefix)?),
            None => format!("(global-name {})", serde_json::to_string(name)?),
        };
        text.push_str(&format!("(allow mach-lookup {rule})\n"));
    }
    if !grants.unix_sockets.is_empty() {
        text.push_str("(allow system-socket (socket-domain AF_UNIX))\n");
        for path in &grants.unix_sockets {
            text.push_str(&format!(
                "(allow network-outbound (remote unix-socket (path-literal {})))\n",
                quoted(path)?
            ));
        }
    }
    if grants.localhost {
        text.push_str("(allow network-outbound (remote ip \"localhost:*\"))\n");
        text.push_str("(allow network-inbound network-bind (local ip \"localhost:*\"))\n");
    }
    if grants.apple_events {
        // 与 sandbox-runtime 的 allowAppleEvents 同一组：发事件、经 LaunchServices 打开 App。
        text.push_str(include_str!("macos-apple-events.sbpl"));
    }
    Ok(text)
}

pub fn command(
    program: &str,
    args: &[String],
    policy: &ExecutionPolicy,
) -> anyhow::Result<Command> {
    let mut command = Command::new("/usr/bin/sandbox-exec");
    command
        .args(["-p", &profile(policy)?, "--", program])
        .args(args);
    Ok(command)
}
