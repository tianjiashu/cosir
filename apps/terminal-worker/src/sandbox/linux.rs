use super::{linux_seccomp, ExecutionPolicy};
use std::collections::BTreeSet;
use std::io::{Seek, SeekFrom, Write};
use std::os::fd::AsRawFd;
use std::os::unix::process::CommandExt;
use std::process::Command;

/// bubblewrap 的规则不表达 Mach 服务、socket 与 Apple Events 的放行。
pub(super) const GRANTS_ENFORCEABLE: bool = false;

/// 不联网的命令有没有自己的回环：有。bwrap `--unshare-net` 把命令放进新网络命名空间，里面只有私有的 `lo`，
/// 命令访问 localhost 到不了宿主机上的服务，自己在回环上起的服务也只有自己连得上。由下面的单测核对 bwrap 参数。
/// Worker 运行时不读它：这是给后端的平台声明（后端契约测试按名字解析本文件）。
#[allow(dead_code)]
pub(super) const PRIVATE_LOOPBACK: bool = true;

/// bwrap 留下外壳与命名空间 init 两层，命令在新 PID namespace 里：按命名空间认成员。
pub(super) const BOUNDARY: crate::process::containment::ExecBoundary =
    crate::process::containment::ExecBoundary::PidNamespace;

pub fn command(
    program: &str,
    args: &[String],
    policy: &ExecutionPolicy,
) -> anyhow::Result<Command> {
    let executable = std::env::current_exe()?;
    let bwrap = executable
        .parent()
        .ok_or_else(|| anyhow::anyhow!("worker directory unavailable"))?
        .join("cosir-bwrap");
    anyhow::ensure!(bwrap.is_file(), "bundled cosir-bwrap is unavailable");
    bwrap_command(Command::new(bwrap), program, args, policy)
}

/// 在已定位的 bwrap 上拼出全部参数；与定位分开，单测不依赖打包好的 cosir-bwrap。
fn bwrap_command(
    mut command: Command,
    program: &str,
    args: &[String],
    policy: &ExecutionPolicy,
) -> anyhow::Result<Command> {
    command.args([
        "--die-with-parent",
        "--new-session",
        "--unshare-user",
        "--disable-userns",
        "--unshare-pid",
        "--unshare-ipc",
        "--cap-drop",
        "ALL",
        "--ro-bind",
        "/",
        "/",
    ]);
    // 不放行 /tmp：它是本机所有用户和程序共用的目录。临时文件走会话临时目录（后端把 TMPDIR/TMP/TEMP
    // 指向它，GNU mktemp、Python tempfile 都认）；macOS 要另放行用户临时目录，是因为那里的 mktemp
    // 不认 TMPDIR。硬编码 /tmp 的程序在默认档写不了，需要提权。

    // 网络边界只在这里：不联网就进新网络命名空间，只剩私有回环（`PRIVATE_LOOPBACK`；seccomp 不再重复禁网，
    // 见 linux_seccomp）。
    if !policy.network {
        command.arg("--unshare-net");
    }
    for root in &policy.writable_roots {
        command.arg("--bind").arg(root).arg(root);
    }
    // 固定可写区内保护路径的祖先为挂载点，防止整目录改名后重建旧程序路径。
    let read_only = policy.read_only_paths()?;
    let ancestors: BTreeSet<_> = read_only
        .iter()
        .flat_map(|path| path.ancestors().skip(1))
        .filter(|path| {
            policy
                .writable_roots
                .iter()
                .any(|root| path.starts_with(root))
        })
        .collect();
    for ancestor in ancestors {
        command.arg("--bind").arg(ancestor).arg(ancestor);
    }
    for root in &read_only {
        command.arg("--ro-bind").arg(root).arg(root);
    }
    // 固定系统视图放在所有宽泛授权之后，批准 / 也不能重新暴露宿主 proc 或设备。
    command.args(["--proc", "/proc", "--dev", "/dev"]);
    // 遮蔽必须晚于只读 bind，否则上层只读 bind 会把秘密重新暴露。
    for root in &policy.denied_read {
        if root.is_dir() {
            command.arg("--tmpfs").arg(root);
        } else {
            command.arg("--ro-bind").arg("/dev/null").arg(root);
        }
    }
    for root in &policy.readable_exceptions {
        command.arg("--ro-bind").arg(root).arg(root);
    }
    // scratch 是保护数据根里的显式写例外，必须在遮蔽之后恢复。
    for root in &policy.writable_exceptions {
        command.arg("--bind").arg(root).arg(root);
    }
    for root in &policy.denied_read {
        if root.is_dir() {
            command.arg("--remount-ro").arg(root);
        }
    }
    let mut filter = tempfile::tempfile()?;
    filter.write_all(&linux_seccomp::compile()?)?;
    filter.seek(SeekFrom::Start(0))?;
    let fd = filter.as_raw_fd();
    command
        .arg("--seccomp")
        .arg(fd.to_string())
        .arg("--")
        .arg(program)
        .args(args);
    // fork 后只做 async-signal-safe 的 fd 操作；规则、分配和日志均在父进程完成。
    unsafe {
        command.pre_exec(move || {
            if libc::fcntl(filter.as_raw_fd(), libc::F_SETFD, 0) == -1 {
                return Err(std::io::Error::last_os_error());
            }
            Ok(())
        });
    }
    Ok(command)
}

#[cfg(test)]
mod tests {
    use super::{bwrap_command, ExecutionPolicy, PRIVATE_LOOPBACK};
    use std::process::Command;

    fn unshares_network(network: bool) -> bool {
        let policy = ExecutionPolicy {
            full_access: false,
            network,
            writable_roots: Vec::new(),
            writable_exceptions: Vec::new(),
            denied_read: Vec::new(),
            readable_exceptions: Vec::new(),
            readonly_roots: Vec::new(),
            grants: Default::default(),
        };
        let command = bwrap_command(Command::new("cosir-bwrap"), "/bin/true", &[], &policy)
            .expect("bwrap arguments");
        command.get_args().any(|arg| arg == "--unshare-net")
    }

    /// `PRIVATE_LOOPBACK` 是后端读的事实（契约测试按名字解析），这里核对它与 bwrap 参数一致：
    /// 不联网时新建网络命名空间当且仅当声明了私有回环；联网时不新建。
    #[test]
    fn private_loopback_matches_the_network_namespace() {
        assert_eq!(unshares_network(false), PRIVATE_LOOPBACK);
        assert!(!unshares_network(true));
    }
}
