"""宿主机 shell 执行后端（LOCAL）：经 Terminal Worker 的执行模式跑一条命令并交回结局。

本模块只负责「这条命令用什么程序、什么参数启动」与「worker 报回的事件怎样归一成结果」；输出交给
调用方持有的 ``CommandOutput``，不在这里决定怎样给模型与卡片看。不做危险命令判定、不做权限校验、
不组装 ``ToolObservation``（由 ``ExecuteTerminalTool`` 负责）。命令进程由 worker 启动与清理：stdin
置空、stdout / stderr 合并、以新进程组（Windows 为 Job）启动；命令结束时它留下的进程一并被结束
（自行 ``setsid`` 脱离进程组的守护进程除外，留给沙箱），超时与取消先 HUP，0.5 秒后仍在的发 TERM，
满 1 秒发 KILL，每种信号只发一次。后端被强杀时 worker 读到 stdin EOF 自行清理，命令不会成为孤儿。

``shell="auto"`` 在 POSIX 上是 ``sh``、在 Windows 上是 ``cmd``（见 :func:`shell_display_name`）；cmd
把命令原文交给 ``<COMSPEC> /c``，其余 shell 把命令作为单个参数传入。可执行文件一律经
``host_shells.find_shell`` 定位，与参数模型的可用 shell 探测同一口径。取舍与证据见 ``_resolve_command``。
"""

import threading
import uuid
from collections.abc import Mapping
from dataclasses import dataclass
from typing import Literal, cast

from app.common.config.logging.logger import log
from app.common.host_platform import HostPlatform
from app.tools.shell.host_shells import find_shell
from app.tools.terminal_runtime.command.command_output import CommandOutput
from app.tools.terminal_runtime.command.execution_result import ExecutionResult
from app.tools.terminal_runtime.errors import TerminalWorkerUnavailableError
from app.tools.terminal_runtime.permissions.execution_policy import TerminalExecutionPolicy
from app.tools.terminal_runtime.worker_client import ProcessTerminalWorker

# 要求停止（超时或取消）后等 worker 报回退出的时限：它清理整组最多 1 秒宽限、排空输出最多 2 秒，
# 留足余量；到点仍无回音由 ``close`` 结束 worker 进程。这是停止收尾的唯一时限，上层不再另设。
_SHUTDOWN_WAIT_SECONDS = 10.0

_WORKER_LOST = "the terminal worker stopped unexpectedly"

BackendStop = Literal["timed_out", "cancelled"]


@dataclass(frozen=True)
class _Launch:
    """worker 执行模式的启动参数；``raw_args`` 只在 Windows 上为真（参数按原文进命令行）。"""

    program: str
    args: tuple[str, ...]
    raw_args: bool = False


class _Outcome:
    """worker 报回的结局：读线程写入 ``exit``（或因断开留空），``ended`` set 之后执行线程读取。

    结束时同时置位后端的 ``wake``：执行线程只等这一个事件，命令结束与停止请求都能叫醒它。
    """

    def __init__(self, wake: threading.Event) -> None:
        self.ended = threading.Event()
        self.exit: Mapping[str, object] | None = None
        self._wake = wake

    def end(self, exit: Mapping[str, object] | None) -> None:
        """``exit`` 为 ``None`` 是断开：不覆盖已经报回的结局（断开总在 ``exit`` 之后补发）。"""
        if exit is not None:
            self.exit = exit
        self.ended.set()
        self._wake.set()


class LocalExecutionBackend:
    """宿主机 shell 执行后端：一个实例只跑一条命令。

    ``stop`` 可在任意线程调用（作业撤销的唤醒回调）：命令还没启动时记下、不再启动；已在运行时让
    worker 结束整组进程。结局由 worker 的 ``exit.reason`` 决定（停止请求与命令退出谁先到由 worker
    裁决）；本对象只记得「自己为什么要求停止」（超时或取消，先到者为准），在结局是 ``stopped`` 时
    据此给出 ``timed_out`` / ``cancelled``。
    """

    def __init__(self) -> None:
        self._lock = threading.Lock()
        self._stop_cause: BackendStop | None = None
        self._worker: ProcessTerminalWorker | None = None
        # 「该收尾了」：命令结束或任何停止请求都置位它（见 ``execute`` 的等待）。
        self._wake = threading.Event()

    def stop(self) -> None:
        """要求停止这条命令；不等待，结果仍由 ``execute`` 返回。"""
        self._request_stop("cancelled")

    def _request_stop(self, cause: BackendStop) -> None:
        """记下停止原因（只有第一次生效），worker 已启动时立即要求它停止。"""
        with self._lock:
            if self._stop_cause is not None:
                return
            self._stop_cause = cause
            worker = self._worker
        self._wake.set()
        if worker is not None:
            worker.shutdown()

    def execute(
        self,
        command: str,
        cwd: str,
        timeout: float | None,
        output: CommandOutput,
        shell: str = "auto",
        extra_env: Mapping[str, str] | None = None,
        *,
        policy: TerminalExecutionPolicy,
    ) -> ExecutionResult:
        """在宿主机同步执行一条命令并把输出交给 ``output``。

        参数:
            command: 待执行命令。
            cwd: 工作目录（绝对路径，调用方已校验存在）。
            timeout: 命令级超时秒数；``None`` 不限时（只有停止请求或命令自己结束）。
            output: 调用方创建并持有的输出收集点；本方法只在 worker 读线程里喂入，不封存它（谁创建谁
                ``finish``，封存与「输出 → 实时通道 → 运行中命令」的收尾顺序都在调用方一处）。
            shell: shell 名称；``auto`` 在 POSIX 是 ``sh``、Windows 是 ``cmd``（见
                :func:`shell_display_name`），显式值直接启动对应 shell，避免嵌套 shell 的二次解析。
            extra_env: 叠加在用户命令环境之上、只给这条命令的变量（如 ``COSIR_SCRATCH_DIR``）。

        返回:
            ``ExecutionResult``，结局见 ``CommandEnd``。启动前已被要求停止时不启动命令，直接返回
            ``cancelled``。shell 不可用与 worker 起不来都是 ``start_failed`` 结果，不抛出。

        异常:
            其余异常（如 ``worker.close`` 收尸超时）照常上抛，由调用方的收尾（``finally``）兜住。
        """
        try:
            launch = _resolve_command(command, shell)
        except ValueError as exc:
            return _start_failed(str(exc))
        with self._lock:
            if self._stop_cause is not None:
                return ExecutionResult(end="cancelled")
        outcome = _Outcome(self._wake)
        try:
            worker = ProcessTerminalWorker(f"exec-{uuid.uuid4().hex}")
            worker.start_exec(
                launch.program,
                launch.args,
                raw_args=launch.raw_args,
                cwd=cwd,
                on_event=lambda event: _observe(event, output, outcome),
                extra_env=extra_env,
                policy=policy.model_dump(mode="json"),
            )
        except TerminalWorkerUnavailableError as exc:
            return _start_failed(str(exc))
        with self._lock:
            self._worker = worker
            stopping = self._stop_cause is not None
        if stopping:
            # 握手期间到的停止：命令可能已经启动，交给 worker 停下并如实报回谁先结束。
            worker.shutdown()

        try:
            if not self._wake.wait(timeout):
                self._request_stop("timed_out")
            # 命令已结束时立即返回；否则已要求停止（超时或取消同一条路），只限时等 worker 报回。
            outcome.ended.wait(_SHUTDOWN_WAIT_SECONDS)
        finally:
            worker.close()
        with self._lock:
            cause = self._stop_cause
        return _result(outcome.exit, cause, command)


def _result(
    exit: Mapping[str, object] | None,
    cause: BackendStop | None,
    command: str,
) -> ExecutionResult:
    """把 worker 的 ``exit`` 与本端的停止原因归一成结果；``exit`` 为空表示 worker 没报结局。

    启动失败的原因由 worker 写全（失败在哪一步、哪条路径）：只有它知道是程序、工作目录还是沙箱路径找不到。"""
    if exit is None:
        if cause is not None:
            # 已要求停止但 worker 到点没报回（已被 ``close`` 结束）：停止原因仍是事实，清理未确认。
            log.warning(
                "terminal_exec_stop_unconfirmed",
                extra={
                    "msg": "要求停止后 Terminal Worker 未报回结局",
                    "data": {"cause": cause, "command_preview": command[:200]},
                },
            )
            return ExecutionResult(end=cause)
        log.warning(
            "terminal_exec_worker_lost",
            extra={
                "msg": "Terminal Worker 在命令结束前断开，结果未知",
                "data": {"command_preview": command[:200]},
            },
        )
        return ExecutionResult(end="worker_failed", failure=_WORKER_LOST)
    reason = exit["reason"]
    if reason == "exited":
        signal = exit.get("signal")
        if isinstance(signal, int):
            return ExecutionResult(end="signaled", signal=signal)
        return ExecutionResult(end="exited", exit_code=cast(int, exit["exit_code"]))
    if reason == "start_failed":
        return _start_failed(str(exit["message"]))
    if reason == "stopped" and cause is not None:
        return ExecutionResult(end=cause)
    # 心跳超时、worker 自身故障，或没有请求却被停止：命令可能已执行，结局未知。
    message = exit.get("message")
    log.warning(
        "terminal_exec_worker_failed",
        extra={
            "msg": "Terminal Worker 未能正常结束命令",
            "data": {"reason": reason, "message": message, "command_preview": command[:200]},
        },
    )
    detail = f"{_WORKER_LOST} ({reason}{f': {message}' if message else ''})"
    return ExecutionResult(end="worker_failed", failure=detail)


def _observe(event: Mapping[str, object], output: CommandOutput, outcome: _Outcome) -> None:
    """worker 读线程里的事件回调：输出进收集点，结局记进 ``outcome``。``exit`` 是最后一个事件。"""
    kind = event.get("type")
    if kind == "output":
        # 字节已在 worker 边界解码并校验（见 ``ProcessTerminalWorker._read_events``）。
        output.feed(cast(bytes, event["data"]))
    elif kind == "exit":
        outcome.end(event)
    elif kind == "disconnected":
        outcome.end(None)
    elif kind == "error":
        # 非致命诊断（清理失败等），结局照常由 ``exit`` 报回；这里只留排查线索。
        log.warning(
            "terminal_exec_worker_error",
            extra={
                "msg": "Terminal Worker 执行模式报错",
                "data": {"code": event.get("code"), "message": event.get("message")},
            },
        )


def _start_failed(reason: str) -> ExecutionResult:
    return ExecutionResult(end="start_failed", failure=reason)


def shell_display_name(shell: str) -> str:
    """这条命令实际由哪种 shell 解释：``auto`` 在 POSIX 是 ``sh``、Windows 是 ``cmd``，其余原样。

    ``auto`` 的含义只在这里：运行中命令的表头显示它，:func:`_resolve_command` 按它启动。
    """
    if shell != "auto":
        return shell
    return "cmd" if HostPlatform.current().windows else "sh"


def _resolve_command(command: str, shell: str) -> _Launch:
    """把 shell 选择转换为 worker 执行模式的启动参数。

    - Windows 的 ``cmd``（含 ``auto``）：``<COMSPEC> /c "<命令原文>"``，按原文拼进命令行
      （``raw_args``），与 Python ``subprocess`` 的 ``shell=True`` 同一形态，命令内部的引号原样到达 cmd。
    - 其余 shell（含 POSIX 的 ``auto`` 即 ``sh``）：``<shell> <启动参数> <命令>``，命令作为**单个参数**
      经 MSVCRT 规则转义传递。

    转义职责（本函数的契约核心）：参数形态下命令内的引号按 MSVCRT 规则转义成 ``\\"``。
    PowerShell 的参数解析接受 ``\\"``，所以该形态在 ``powershell`` / ``pwsh`` 上可用；cmd 不还原
    ``\\"``，含引号的命令（如 ``dir /a /s /b "C:\\Program Files"``）会变成无意义路径并报「文件名、
    目录名或卷标语法不正确」，故 cmd 用命令原文形态。

    不能把显式 shell「统一改成原文形态」的原因：``powershell`` / ``pwsh`` 的命令原文一旦不经参数
    元素、直接拼进命令行，PowerShell 自身的参数解析会吃掉引号并把引号内的空格当作参数分隔符
    （实测 ``-Command Write-Output "a b"`` 输出两行），参数形态才是正确契约。POSIX 没有命令行这
    一层，参数整体传递。

    只解析本机可执行文件与拼装启动参数，不启动进程；未知、平台不支持或未安装的 shell 通过
    ``ValueError`` 交给 execute 转为启动失败结果。
    """

    windows = HostPlatform.current().windows
    name = shell_display_name(shell)
    if windows and name == "cmd":
        return _Launch(_locate(name), (f'/c "{command}"',), raw_args=True)
    # 可下发的 shell 由平台参数模型约束（POSIX 契约没有 powershell），这里只拼装启动形态。
    if name == "pwsh" or (windows and name == "powershell"):
        launch: tuple[str, ...] = ("-NoLogo", "-NoProfile", "-NonInteractive", "-Command")
    elif not windows and name in {"sh", "bash", "zsh", "fish"}:
        launch = ("-c",)
    else:
        raise ValueError(f"unsupported shell '{shell}'")
    return _Launch(_locate(name), (*launch, command))


def _locate(name: str) -> str:
    executable = find_shell(name)
    if executable is None:
        raise ValueError(f"{name} is not available")
    return executable
