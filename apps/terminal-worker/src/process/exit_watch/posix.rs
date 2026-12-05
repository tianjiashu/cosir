//! POSIX 的退出观察：`waitid(WNOWAIT)` 读退出状态、不回收（为什么见模块说明）。

use std::io;

use super::platform::siginfo_pid_status;
use super::ChildExit;

/// 被信号结束时的信号；正常退出为 `None`。
pub(super) fn exit_signal(status: &std::process::ExitStatus) -> Option<i32> {
    std::os::unix::process::ExitStatusExt::signal(status)
}

/// 阻塞到子进程退出，不回收。
pub fn wait_exit(pid: u32) -> io::Result<ChildExit> {
    loop {
        match observe(pid, 0) {
            Ok(Some(exit)) => return Ok(exit),
            // 不带 WNOHANG 时 waitid 只在子进程退出后返回。
            Ok(None) => continue,
            Err(error) if error.kind() == io::ErrorKind::Interrupted => continue,
            Err(error) => return Err(error),
        }
    }
}

/// 子进程已退出时返回退出状态，仍在运行返回 `None`；都不回收。
pub fn poll_exit(pid: u32) -> io::Result<Option<ChildExit>> {
    observe(pid, libc::WNOHANG)
}

fn observe(pid: u32, extra_flags: libc::c_int) -> io::Result<Option<ChildExit>> {
    let mut info = unsafe { std::mem::zeroed::<libc::siginfo_t>() };
    let result = unsafe {
        libc::waitid(
            libc::P_PID,
            pid as libc::id_t,
            &mut info,
            libc::WEXITED | libc::WNOWAIT | extra_flags,
        )
    };
    if result != 0 {
        return Err(io::Error::last_os_error());
    }
    let (reported_pid, status) = siginfo_pid_status(&info);
    // WNOHANG 且子进程仍在运行时 waitid 返回 0、si_pid 为 0。
    if reported_pid == 0 {
        return Ok(None);
    }
    Ok(Some(if info.si_code == libc::CLD_EXITED {
        ChildExit {
            code: Some(status as u32),
            signal: None,
        }
    } else {
        // 只等 WEXITED，其余 si_code 只有 CLD_KILLED / CLD_DUMPED，status 是信号。
        ChildExit {
            code: None,
            signal: Some(status),
        }
    }))
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::process::Command;
    use std::time::Duration;

    #[test]
    fn observes_exit_code_and_signal_without_reaping() {
        let mut exited = Command::new("/bin/sh")
            .args(["-c", "exit 3"])
            .spawn()
            .unwrap();
        let expected = ChildExit {
            code: Some(3),
            signal: None,
        };
        assert_eq!(wait_exit(exited.id()).unwrap(), expected);
        // 未回收：还能再观察一次，回收也拿到同一状态。
        assert_eq!(poll_exit(exited.id()).unwrap(), Some(expected));
        assert_eq!(exited.wait().unwrap().code(), Some(3));

        let mut running = Command::new("/bin/sleep").arg("5").spawn().unwrap();
        assert_eq!(poll_exit(running.id()).unwrap(), None);
        unsafe { libc::kill(running.id() as libc::pid_t, libc::SIGTERM) };
        std::thread::sleep(Duration::from_millis(100));
        assert_eq!(
            wait_exit(running.id()).unwrap(),
            ChildExit {
                code: None,
                signal: Some(libc::SIGTERM)
            }
        );
        running.wait().unwrap();
    }
}
