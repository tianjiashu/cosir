//! 文件系统与网络边界由 bwrap 执行；此处独立编译始终生效的进程/IPC 与 socket 地址族限制。
//!
//! 联不联网只由 bwrap 决定（不联网时 `--unshare-net`：命令在新网络命名空间里，只有私有的 `lo`），
//! 这里不重复禁网：两档都只放行 IP socket，默认档里它们只够得着沙箱自己的回环（起服务、连本地端口），
//! 出不了外网，也碰不到宿主回环上的服务。其他地址族一律拒绝——带路径的 AF_UNIX 能连宿主上的
//! socket（如 docker.sock），seccomp 又不能按路径放行。
use seccompiler::{
    BpfProgram, SeccompAction, SeccompCmpArgLen, SeccompCmpOp, SeccompCondition, SeccompFilter,
    SeccompRule, TargetArch,
};
use std::collections::BTreeMap;

pub fn compile() -> anyhow::Result<Vec<u8>> {
    let mut rules = BTreeMap::new();
    for nr in [
        libc::SYS_ptrace,
        libc::SYS_process_vm_readv,
        libc::SYS_process_vm_writev,
        libc::SYS_request_key,
        libc::SYS_io_uring_setup,
        libc::SYS_io_uring_enter,
        libc::SYS_io_uring_register,
        libc::SYS_mount,
        libc::SYS_umount2,
        libc::SYS_setns,
        libc::SYS_unshare,
        libc::SYS_open_by_handle_at,
    ] {
        rules.insert(nr, Vec::new());
    }
    let condition =
        |index, op, value| SeccompCondition::new(index, SeccompCmpArgLen::Dword, op, value);
    rules.insert(
        libc::SYS_socket,
        vec![SeccompRule::new(vec![
            condition(0, SeccompCmpOp::Ne, libc::AF_INET as u64)?,
            condition(0, SeccompCmpOp::Ne, libc::AF_INET6 as u64)?,
        ])?],
    );
    // 匿名 stream pair 供子进程管理使用；不开放可重新连接宿主 socket 的 datagram pair。
    let mut pair_rules = vec![SeccompRule::new(vec![condition(
        0,
        SeccompCmpOp::Ne,
        libc::AF_UNIX as u64,
    )?])?];
    for socket_type in (0..16).filter(|value| *value != libc::SOCK_STREAM) {
        pair_rules.push(SeccompRule::new(vec![condition(
            1,
            SeccompCmpOp::MaskedEq(0xf),
            socket_type as u64,
        )?])?);
    }
    rules.insert(libc::SYS_socketpair, pair_rules);
    #[cfg(target_arch = "x86_64")]
    {
        // x32 共用 audit arch，整段拒绝，避免另一个 syscall 编号空间绕过规则。
        for nr in 0..=550 {
            rules.insert(0x4000_0000 | nr, Vec::new());
        }
    }
    let arch = if cfg!(target_arch = "x86_64") {
        TargetArch::x86_64
    } else if cfg!(target_arch = "aarch64") {
        TargetArch::aarch64
    } else {
        anyhow::bail!("unsupported Linux sandbox architecture")
    };
    let program: BpfProgram = SeccompFilter::new(
        rules,
        SeccompAction::Allow,
        SeccompAction::Errno(libc::EPERM as u32),
        arch,
    )?
    .try_into()?;
    // sock_filter 的 UAPI 布局固定为 code:u16,jt:u8,jf:u8,k:u32；避免转译中引入未初始化填充。
    let mut bytes = Vec::with_capacity(program.len() * 8);
    for instruction in program {
        bytes.extend_from_slice(&instruction.code.to_ne_bytes());
        bytes.extend([instruction.jt, instruction.jf]);
        bytes.extend_from_slice(&instruction.k.to_ne_bytes());
    }
    Ok(bytes)
}
