use std::ffi::OsString;
use std::io::{Read, Write};
use std::sync::mpsc::{sync_channel, SyncSender, TrySendError};
use std::sync::{Arc, Mutex};

use portable_pty::{native_pty_system, Child, CommandBuilder, MasterPty, PtySize};

use crate::process::containment::Containment;
use crate::process::exit_watch::ChildExit;
use crate::session::geometry::Geometry;

/// 写入队列容量（帧）：与后端输入队列同量级；单帧是一次输入，不超过 64 KiB（填入开启括号粘贴时
/// 另加 12 字节包裹）。
const WRITE_QUEUE_FRAMES: usize = 64;

/// 写入没有交给写线程。`Full` 是背压，只拒绝这一次；`Closed` 是写线程已因 PTY 写失败退出。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum WriteRejected {
    Full,
    Closed,
}

pub struct PtyRuntime {
    // master 随 shell 存活：resize 与 ConPTY 都依赖它。
    master: Arc<Mutex<Box<dyn MasterPty + Send>>>,
    // 写入只经专用写线程：前台程序不读输入时 PTY 只缓冲约 1 KB，同步写会卡住调用方——控制循环
    // 卡住则心跳、关闭都处理不了；读线程卡住（回写查询应答）则输出不再被读走，程序写输出也
    // 阻塞、更不会读输入，形成死锁。
    writes: SyncSender<Vec<u8>>,
    // shell 的 PID：POSIX 上退出只经它观察、不回收（`exit_status`），回收只在 `terminate` 里清理之后。
    #[cfg(unix)]
    pid: u32,
    child: Mutex<Box<dyn Child + Send + Sync>>,
    containment: Mutex<Containment>,
}

pub struct SpawnedPty {
    pub runtime: Arc<PtyRuntime>,
    pub reader: Box<dyn Read + Send>,
}

impl PtyRuntime {
    pub fn spawn(
        shell: Vec<String>,
        cwd: String,
        env: &[(String, String)],
        geometry: Geometry,
    ) -> anyhow::Result<SpawnedPty> {
        if shell.is_empty() {
            anyhow::bail!("shell argv must not be empty")
        }
        let pty_system = native_pty_system();
        let pair = pty_system.openpty(pty_size(geometry))?;
        let mut command =
            CommandBuilder::from_argv(shell.into_iter().map(OsString::from).collect::<Vec<_>>());
        command.cwd(cwd);
        // 终端类型由本 worker 的屏幕内核（xterm 兼容）决定，不继承宿主进程的 TERM：
        // 桌面宿主拉起的后端通常没有 TERM，readline 会退化为 dumb 终端（横向滚动、
        // 提示符整行重画），bash 3.2 下命令行回显因此错乱并误触发输出匹配。
        command.env("TERM", "xterm-256color");
        for (key, value) in env {
            command.env(key, value);
        }
        #[cfg(windows)]
        Self::stop_ignoring_ctrl_c();
        let mut child = pair.slave.spawn_command(command)?;
        let Some(_pid) = child.process_id() else {
            let _ = child.kill();
            let _ = child.wait();
            anyhow::bail!("terminal shell pid unavailable");
        };
        let containment = match Containment::for_session(child.as_ref()) {
            Ok(containment) => containment,
            Err(error) => {
                let _ = child.kill();
                let _ = child.wait();
                return Err(error);
            }
        };
        drop(pair.slave);
        let reader = pair.master.try_clone_reader()?;
        let writes = spawn_writer(pair.master.take_writer()?)?;
        let runtime = Arc::new(Self {
            master: Arc::new(Mutex::new(pair.master)),
            writes,
            #[cfg(unix)]
            pid: _pid,
            child: Mutex::new(child),
            containment: Mutex::new(containment),
        });
        Ok(SpawnedPty { runtime, reader })
    }

    /// Windows：清掉从上游继承来的「忽略 Ctrl+C」，shell 才收得到用户在 ConPTY 里按的 Ctrl+C。
    ///
    /// 这个属性随 `CreateProcess` 一路继承：以 `CREATE_NEW_PROCESS_GROUP` 启动、或调过
    /// `SetConsoleCtrlHandler(NULL, TRUE)` 的祖先进程（CI 的执行器、部分启动器与 IDE）会让后端、本 worker 直到
    /// shell 全都忽略 Ctrl+C，前台命令打不断。属性是进程级的，在派生 shell 之前清一次即可；worker 自己的控制台
    /// 没人发 Ctrl+C，不受影响。失败只意味着保持继承来的状态，没有别的补救，忽略返回值。
    #[cfg(windows)]
    fn stop_ignoring_ctrl_c() {
        unsafe { windows_sys::Win32::System::Console::SetConsoleCtrlHandler(None, 0) };
    }

    /// 按序交给写线程，不阻塞调用方；字节真正写进 PTY 的时机取决于前台程序何时读输入。
    pub fn write(&self, data: &[u8]) -> Result<(), WriteRejected> {
        self.writes
            .try_send(data.to_vec())
            .map_err(|error| match error {
                TrySendError::Full(_) => WriteRejected::Full,
                TrySendError::Disconnected(_) => WriteRejected::Closed,
            })
    }

    /// 只调整 PTY；屏幕内核由调用方在同一把屏幕锁内同步调整，二者不能分开发生。
    pub fn resize(&self, geometry: Geometry) -> anyhow::Result<()> {
        let master = self
            .master
            .lock()
            .map_err(|_| anyhow::anyhow!("pty master lock poisoned"))?;
        master.resize(pty_size(geometry))
    }

    /// shell 已退出时返回退出状态。POSIX 上只观察、不回收：回收之后 shell 的 PID（即会话号）可能
    /// 被复用，会话清理就会认错进程（见 `containment`）。Windows 以句柄观察，PTY 层不区分信号。
    pub fn exit_status(&self) -> anyhow::Result<Option<ChildExit>> {
        #[cfg(unix)]
        {
            Ok(crate::process::exit_watch::poll_exit(self.pid)?)
        }
        #[cfg(not(unix))]
        {
            let mut child = self
                .child
                .lock()
                .map_err(|_| anyhow::anyhow!("pty child lock poisoned"))?;
            Ok(child.try_wait()?.map(|status| ChildExit {
                code: Some(status.exit_code()),
                signal: None,
            }))
        }
    }

    /// 结束会话里的全部进程并回收 shell，返回它的退出状态。会话关闭与 shell 自己退出都走这里；清理在回收
    /// 之前，所以 POSIX 上 shell 此时至多是僵尸，`kill` 打到的仍是它自己。退出状态在回收前按 PID 观察
    /// （带信号）：回收之后就拿不到了，被停下的会话靠它在 `exit` 里带上 shell 被停下时的状态。
    pub fn terminate(&self) -> anyhow::Result<ChildExit> {
        let mut child = self
            .child
            .lock()
            .map_err(|_| anyhow::anyhow!("pty child lock poisoned"))?;
        let mut containment = self
            .containment
            .lock()
            .map_err(|_| anyhow::anyhow!("containment lock poisoned"))?;
        let cleanup = containment.terminate();
        // 观察必须在 `kill` 之前：portable_pty 的 `kill` 发 SIGHUP 后用 `try_wait` 回收，之后按 PID 只得到
        // ECHILD。清理成功时 shell 已是僵尸，这里一定观察得到；兜底只在它还活着时用，那时清理已失败。
        #[cfg(unix)]
        let observed = crate::process::exit_watch::poll_exit(self.pid)?;
        #[cfg(not(unix))]
        let observed: Option<ChildExit> = None;
        // 作业结束失败时由这里兜底；shell 已退出时的报错无意义，所以忽略。
        let _ = child.kill();
        let waited = child.wait()?;
        let status = observed.unwrap_or(ChildExit {
            code: Some(waited.exit_code()),
            signal: None,
        });
        cleanup.map(|()| status)
    }
}

fn pty_size(geometry: Geometry) -> PtySize {
    PtySize {
        rows: geometry.rows,
        cols: geometry.cols,
        pixel_width: 0,
        pixel_height: 0,
    }
}

/// 启动写线程：按序阻塞写入 PTY；写失败即退出，之后的 `write` 得到 `Closed`。
fn spawn_writer(mut writer: Box<dyn Write + Send>) -> anyhow::Result<SyncSender<Vec<u8>>> {
    let (writes, queued) = sync_channel::<Vec<u8>>(WRITE_QUEUE_FRAMES);
    std::thread::Builder::new()
        .name("pty-writer".into())
        .spawn(move || {
            for data in queued {
                if writer
                    .write_all(&data)
                    .and_then(|()| writer.flush())
                    .is_err()
                {
                    return;
                }
            }
        })?;
    Ok(writes)
}

#[cfg(all(test, unix))]
mod tests {
    use super::*;
    use std::time::{Duration, Instant};

    // 目的：前台程序不读输入时写入不阻塞调用方；潜在缺陷：控制循环卡在 PTY 写上，心跳、关闭全部停摆。
    #[test]
    fn write_never_blocks_when_the_foreground_program_does_not_read() {
        let spawned = PtyRuntime::spawn(
            vec!["/bin/sleep".into(), "5".into()],
            "/".into(),
            &[],
            Geometry::new(24, 80).unwrap(),
        )
        .unwrap();
        let chunk = vec![b'x'; 64 * 1024];
        let started = Instant::now();
        let mut rejected = None;
        for _ in 0..WRITE_QUEUE_FRAMES + 4 {
            if let Err(error) = spawned.runtime.write(&chunk) {
                rejected = Some(error);
                break;
            }
        }
        assert_eq!(rejected, Some(WriteRejected::Full));
        assert!(started.elapsed() < Duration::from_secs(1));
        spawned.runtime.terminate().unwrap();
    }
}
