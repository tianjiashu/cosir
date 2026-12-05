//! Windows 的进程归属：两种模式都把首进程挂进 Job Object（`KILL_ON_JOB_CLOSE`），挂入后的子孙都在作业里，
//! 结束作业即结束全部成员；挂入发生在启动之后，其间的短竞态接受。没有 PID 复用问题，执行边界不分种类。

use super::ExecBoundary;

pub struct Containment {
    job: Option<WindowsJob>,
}

impl Containment {
    /// 会话模式：把刚启动的 shell 挂进新作业。
    pub fn for_session(child: &dyn portable_pty::Child) -> anyhow::Result<Self> {
        let handle = child
            .as_raw_handle()
            .ok_or_else(|| anyhow::anyhow!("terminal shell handle unavailable"))?;
        Ok(Self {
            job: Some(WindowsJob::assign(handle)?),
        })
    }

    /// 执行模式：把拉起的子进程挂进新作业；Windows 上沙箱层只声明进程组一种边界，这里不区分。
    pub fn for_exec(child: &std::process::Child, boundary: ExecBoundary) -> anyhow::Result<Self> {
        use std::os::windows::io::AsRawHandle;
        let _ = boundary;
        Ok(Self {
            job: Some(WindowsJob::assign(child.as_raw_handle())?),
        })
    }

    /// 结束作业里的全部进程，不回收首进程；作业只结束一次，再调用直接返回。
    pub fn terminate(&mut self) -> anyhow::Result<()> {
        match self.job.take() {
            Some(mut job) => job.terminate().map_err(Into::into),
            None => Ok(()),
        }
    }
}

struct WindowsJob(windows_sys::Win32::Foundation::HANDLE);

unsafe impl Send for WindowsJob {}

unsafe impl Sync for WindowsJob {}

impl WindowsJob {
    fn assign(process: windows_sys::Win32::Foundation::HANDLE) -> anyhow::Result<Self> {
        use std::ptr::null;
        use windows_sys::Win32::System::JobObjects::{
            AssignProcessToJobObject, CreateJobObjectW, JobObjectExtendedLimitInformation,
            SetInformationJobObject, JOBOBJECT_BASIC_LIMIT_INFORMATION,
            JOBOBJECT_EXTENDED_LIMIT_INFORMATION, JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE,
        };

        let handle = unsafe { CreateJobObjectW(null(), null()) };
        if handle.is_null() {
            anyhow::bail!("failed to create terminal worker job object")
        }
        let job = WindowsJob(handle);
        let mut limits = JOBOBJECT_EXTENDED_LIMIT_INFORMATION {
            BasicLimitInformation: JOBOBJECT_BASIC_LIMIT_INFORMATION {
                LimitFlags: JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE,
                ..unsafe { std::mem::zeroed() }
            },
            ..unsafe { std::mem::zeroed() }
        };
        let configured = unsafe {
            SetInformationJobObject(
                handle,
                JobObjectExtendedLimitInformation,
                &mut limits as *mut _ as *mut _,
                std::mem::size_of::<JOBOBJECT_EXTENDED_LIMIT_INFORMATION>() as u32,
            )
        } != 0;
        let assigned = configured && unsafe { AssignProcessToJobObject(job.0, process) != 0 };
        if !assigned {
            anyhow::bail!("failed to assign process to terminal worker job object")
        }
        Ok(job)
    }

    fn terminate(&mut self) -> std::io::Result<()> {
        use windows_sys::Win32::System::JobObjects::TerminateJobObject;

        if unsafe { TerminateJobObject(self.0, 1) } == 0 {
            Err(std::io::Error::last_os_error())
        } else {
            Ok(())
        }
    }
}

impl Drop for WindowsJob {
    fn drop(&mut self) {
        unsafe { windows_sys::Win32::Foundation::CloseHandle(self.0) };
    }
}
