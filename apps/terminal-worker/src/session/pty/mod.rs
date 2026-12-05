//! 会话模式的 PTY：派生 shell、写入队列、调整尺寸、观察退出与收尾。平台差异（shell 退出怎么观察、
//! 派生前的准备、读端关闭时报什么错、PTY 种类）在 `posix` / `windows`，本文件只做选择与公共部分。

use std::ffi::OsString;
use std::io::{Read, Write};
use std::sync::mpsc::{sync_channel, SyncSender, TrySendError};
use std::sync::{Arc, Mutex};

use portable_pty::{native_pty_system, Child, CommandBuilder, MasterPty, PtySize};

use crate::process::containment::Containment;
use crate::process::exit_watch::ChildExit;
use crate::session::geometry::Geometry;

#[cfg(unix)]
mod posix;
#[cfg(windows)]
mod windows;

#[cfg(unix)]
use posix as platform;
#[cfg(windows)]
use windows as platform;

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
    // shell 的退出怎么观察是平台事实：POSIX 按 PID 只观察、不回收，Windows 按句柄。
    exit_watch: platform::ShellExitWatch,
    child: Mutex<Box<dyn Child + Send + Sync>>,
    containment: Mutex<Containment>,
}

pub struct SpawnedPty {
    pub runtime: Arc<PtyRuntime>,
    pub reader: Box<dyn Read + Send>,
}

impl PtyRuntime {
    /// 握手里报给后端的 PTY 种类（`unix_pty` / `conpty`）。
    pub const KIND: &'static str = platform::KIND;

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
        platform::before_spawn();
        let mut child = pair.slave.spawn_command(command)?;
        let Some(pid) = child.process_id() else {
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
            exit_watch: platform::ShellExitWatch::new(pid),
            child: Mutex::new(child),
            containment: Mutex::new(containment),
        });
        Ok(SpawnedPty { runtime, reader })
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
        self.exit_watch.poll(&self.child)
    }

    /// 读 PTY 出错时，这是不是「终端已关闭」（会话正常结束）而不是读失败：shell 已退出，或错误码是
    /// 本平台 PTY 关闭时报的那个。
    pub fn read_error_is_terminal_eof(&self, error: &std::io::Error) -> bool {
        self.exit_status().ok().flatten().is_some() || platform::read_error_is_closed(error)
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
        let observed = self.exit_watch.before_reap()?;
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
