//! macOS 的进程枚举与身份：`proc_listallpids` 列号，`proc_pidinfo` 读组号与僵尸状态，`getsid` 读会话号。

use std::io;

use super::posix::ProcessIdentity;
use super::ExecBoundary;

pub(super) fn all_pids() -> io::Result<Vec<libc::pid_t>> {
    // 两次调用之间可能新增进程：按返回的个数留足余量，装满了就加倍重取。
    let mut capacity = 1024;
    loop {
        let mut pids = vec![0 as libc::pid_t; capacity];
        let count = unsafe {
            libc::proc_listallpids(
                pids.as_mut_ptr().cast(),
                (pids.len() * std::mem::size_of::<libc::pid_t>()) as libc::c_int,
            )
        };
        if count <= 0 {
            return Err(io::Error::last_os_error());
        }
        let count = count as usize;
        if count < pids.len() {
            pids.truncate(count);
            return Ok(pids.into_iter().filter(|pid| *pid > 0).collect());
        }
        capacity *= 2;
    }
}

pub(super) fn read_process_identity(pid: libc::pid_t) -> io::Result<Option<ProcessIdentity>> {
    let mut info = unsafe { std::mem::zeroed::<libc::proc_bsdinfo>() };
    let size = unsafe {
        libc::proc_pidinfo(
            pid,
            libc::PROC_PIDTBSDINFO,
            0,
            (&mut info as *mut libc::proc_bsdinfo).cast(),
            std::mem::size_of::<libc::proc_bsdinfo>() as libc::c_int,
        )
    };
    if size <= 0 {
        return Ok(None);
    }
    let session = unsafe { libc::getsid(pid) };
    if session <= 0 {
        return Ok(None);
    }
    Ok(Some(ProcessIdentity {
        pid,
        group: info.pbi_pgid as libc::pid_t,
        session,
        zombie: info.pbi_status == libc::SZOMB,
    }))
}

/// macOS 的沙箱命令（`sandbox-exec` 原地 exec）不另建边界，执行模式只有进程组归属：这个类型取不到值，
/// 只为与 Linux 给出同一组事实。
#[derive(Debug)]
pub(super) enum SandboxMembership {}

impl SandboxMembership {
    pub(super) fn for_exec(boundary: ExecBoundary) -> Option<Self> {
        match boundary {
            ExecBoundary::ProcessGroup => None,
        }
    }

    pub(super) fn identify(&mut self, _shell: libc::pid_t) {
        match *self {}
    }

    pub(super) fn contains(&self, _identity: &ProcessIdentity, _shell: libc::pid_t) -> bool {
        match *self {}
    }
}
