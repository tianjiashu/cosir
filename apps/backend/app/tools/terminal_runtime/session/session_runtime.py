"""单会话执行协调：会话锁保护观察、条件等待、Agent 填入与唯一终态迁移。

service 拥有会话集合、Session 归属与容量；本对象不访问 registry，也不认识应用层。会话锁内只做内存
操作：会话条目的变化经 service 注入的 ``notify_sessions_changed`` 报出（service 交给单线程副作用执行器
在锁外重投影）；终态迁移的赢家由 service 在锁外调用 ``dispose_worker`` 清理 worker。因此 worker 读线程
回调本对象时只会短暂持锁，不做阻塞 IO。

并发约定：
- 等待都在 ``self._condition`` 上进行：worker 事件 ``notify_all`` 唤醒，
  ``WAIT_CANCEL_CHECK_SECONDS`` 时间片只用于复查 Run 取消信号；
- Agent 只能把一行命令填进空提示符（不执行、不等输出），准入只读 shell 集成给出的事实：集成 ready、
  停在提示符、行编辑器开着粘贴模式、且这个提示符出现后还没有任何输入。用户输入从不被拒，也从不经过准入；
- worker 握手（最多数秒）不在会话锁内进行：启动期间快照投影、订阅与 WS 输入都要拿会话锁，
  其中 snapshot 刷新持有全局投影锁，长持会话锁会拖住所有 Session 的投影。
  握手与 worker 关闭由独立的启动互斥 ``_start_lock`` 串行化。``starting`` 期间用户按键与尺寸照常
  进入 worker 的有序输入队列，握手后按序发出（与真实终端的预输入一致）；Agent 填入的准入先判会话
  状态，只在 ``running`` 后接受。
"""

from __future__ import annotations

import base64
import threading
import time
import uuid
from collections.abc import Callable, Mapping
from dataclasses import dataclass
from datetime import UTC, datetime
from typing import Any, Final, Literal

from app.common.config.constant import Constant
from app.common.config.logging.logger import log
from app.tools.terminal_runtime.errors import (
    TerminalPrefillRejectedError,
    TerminalSessionStateError,
    TerminalWorkerUnavailableError,
)
from app.tools.terminal_runtime.observation.line_buffer import TerminalLineBuffer
from app.tools.terminal_runtime.observation.observed_terminal import ObservedTerminal
from app.tools.terminal_runtime.observation.render import (
    TerminalFacts,
    TerminalObservationResult,
    render_terminal_summary,
)
from app.tools.terminal_runtime.observation.terminal_observation import (
    InputSource,
    TerminalObservation,
)
from app.tools.terminal_runtime.session.stream import (
    TerminalStreamAttachment,
    TerminalStreamBuffer,
)
from app.tools.terminal_runtime.worker_client import (
    ProcessTerminalWorker,
    ShellSpec,
    WorkerEventCallback,
)

UserInputResult = Literal["accepted", "session_ended"]

_ACTIVE = frozenset({"starting", "running"})
# worker ``exit.reason`` → 会话失败原因；``exited`` 是 shell 自己结束，单独处理。会话的终态只来自
# ``exit`` 与读线程补发的 ``disconnected``，``error`` 帧从不代表终态（见 Worker 协议）。
_WORKER_EXIT_FAILURES = {
    "stopped": "worker_stopped",
    "heartbeat_timeout": "worker_heartbeat_timeout",
    "failed": "worker_failed",
}


@dataclass(frozen=True)
class TerminalSessionSnapshot:
    """会话在某一时刻的只读事实，取自同一次会话锁内。

    是 runtime 唯一的对外投影：工具卡片、模型摘要与 Transport 会话条目都从它派生；camelCase 的
    wire 形状由 ``assistant_transport`` 映射，不在这里产出。
    """

    terminal_session_id: str
    shell_kind: str
    created_at: datetime
    status: str
    end_reason: str | None
    exit_code: int | None
    integration: str
    command_running: bool
    # Agent 填入的命令还停在提示符上、用户没碰过（见 ``TerminalObservation.prefill_pending``）。
    prefill_pending: bool
    # 给模型的一行摘要（terminal_list 用）：身份、当前状态与最近命令。
    summary: str


@dataclass
class _UserInputMarks:
    """用户输入标注，Agent 下一次观察交付后清空。

    主屏记光标所在逻辑行的范围；全屏程序里光标行是冻结的主屏行，标它会误导，只记「有输入」。
    """

    lines: tuple[int, int] | None = None
    in_screen: bool = False

    @property
    def empty(self) -> bool:
        return self.lines is None and not self.in_screen

    def record(self, buffer: TerminalLineBuffer) -> None:
        if buffer.alternate:
            self.in_screen = True
            return
        cursor = buffer.cursor_line
        first, last = self.lines or (cursor, cursor)
        self.lines = (min(first, cursor), max(last, cursor))


class TerminalSessionRuntime(ObservedTerminal):
    """单会话的状态与并发边界：握手与终态迁移、worker 事件、Agent 填入准入、用户输入、快照与订阅；
    不访问会话集合。读取、条件等待与结果渲染在 ``ObservedTerminal``。
    """

    def __init__(
        self,
        *,
        session_id: int,
        initial_cwd: str,
        spec: ShellSpec,
        notify_sessions_changed: Callable[[int], None],
    ) -> None:
        """只建内存状态与 worker 句柄（解析 worker 路径，未配置时抛
        ``TerminalWorkerUnavailableError``），不启动子进程；握手见 :meth:`start`。"""
        # 身份和用途在会话创建后不变；生命周期字段只在会话锁内更新。
        self.terminal_session_id: Final = f"term_{uuid.uuid4().hex[:12]}"
        # 读取底座按 ``terminal_id`` 统一寻址；会话保留 ``terminal_session_id``（服务、WS、snapshot 都在用）。
        self.terminal_id = self.terminal_session_id
        self.session_id: Final = session_id
        self.initial_cwd: Final = initial_cwd
        self.spec: Final = spec
        self.created_at: Final = datetime.now(UTC)
        self._notify_sessions_changed = notify_sessions_changed
        self._status = "starting"
        self._end_reason: str | None = None
        self._exit_code: int | None = None
        # 句柄随会话常驻；写入前按会话状态拒绝（见 ``_admit_prefill`` 与 ``user_input``），
        # 终态后只有 ``dispose_worker`` 再碰它。
        self._worker: Final = ProcessTerminalWorker(uuid.uuid4().hex)
        # 会话锁：可重入（持锁的辅助方法互相调用），等待都在它上面进行。
        self._condition = threading.Condition(threading.RLock())
        # 只串行化「worker 握手」与「worker 关闭」，从不在会话锁内获取，避免与读线程互等。
        self._start_lock = threading.Lock()
        self._disposal_finished = threading.Event()
        self._stream = TerminalStreamBuffer(
            self.terminal_session_id, Constant.Terminal.MAX_RING_BUFFER_BYTES
        )
        self._observation = TerminalObservation(spec.kind, spec.integration)
        self._user_last_input = float("-inf")
        # shell 报告命令开始时据此记下发起方（见 ``TerminalCommand``）：Agent 只填不执行，命令只可能
        # 由用户回车发起；会话启动脚本等之前没有任何输入时为 None。
        self._last_input_by: InputSource | None = None
        self._user_marks = _UserInputMarks()
        # 上一次无等待读取的（信息版本, 状态, 请求参数），用于识别「无变化的重复读取」。
        self._last_read: tuple[object, ...] | None = None

    # ------------------------------------------------------------------ 生命周期

    @property
    def active(self) -> bool:
        """会话仍处于 starting / running；集合筛选只读这一项，完整快照必须在会话锁内读取。"""
        return self._status in _ACTIVE

    def start(self, on_event: WorkerEventCallback) -> None:
        """在会话锁外完成 worker 握手，成功后迁移为 running。

        握手期间会话可被并发结束（Session 删除、关闭）：``finish`` 照常在会话锁内迁移终态并交出句柄，
        worker 的关闭经 :meth:`dispose_worker` 等握手结束后再进行，慢启动与删除交错时句柄不会脱管，
        也不会在 ``worker.start`` 半途被关闭。握手失败的异常抛给 service 收尾。
        """
        worker = self._worker
        with self._start_lock:
            with self._condition:
                if self._status != "starting":
                    raise TerminalSessionStateError(f"terminal session is {self._status}")
            worker.start(self.spec, self.initial_cwd, on_event)
            with self._condition:
                if self._status != "starting":
                    return
                buffer = self._observation.buffer
                if buffer.rows == 0:
                    # 握手期间已到的 screen 事件比握手尺寸新，不覆盖。
                    buffer.initialize(worker.geometry["rows"], worker.geometry["columns"])
                self._status = "running"
            log.info(
                "terminal_worker_started",
                extra={
                    "msg": "终端 worker 已建立，会话与进程诊断信息已关联",
                    "data": {
                        "session_id": self.session_id,
                        "terminal_session_id": self.terminal_session_id,
                        "worker_instance_id": worker.instance_id,
                        "worker_pid": worker.pid,
                        "shell_executable": self.spec.executable,
                        "geometry": worker.geometry,
                    },
                },
            )
        self.notify_changed()

    def dispose_worker(self) -> None:
        """由终态迁移的赢家调用一次：先等进行中的握手结束，避免与 ``worker.start`` 并发关闭。

        无论关闭成败都标记释放尝试已完成（:meth:`wait_for_disposal` 只等这一步，不等观察者）；
        关闭异常抛给调用方。
        """
        try:
            with self._start_lock:
                self._worker.close()
        finally:
            self._disposal_finished.set()

    def finish(
        self,
        status: Literal["closed", "exited", "failed"],
        reason: str,
        exit_code: int | None = None,
    ) -> bool:
        """原子确定终态并唤醒所有等待。

        只有首次迁移返回 True，调用方随后在锁外 ``dispose_worker``；重复迁移返回 False。终态只落
        ``terminal_session_ended`` 日志、不通知 Agent：会话都是用户的，Agent 经 snapshot 与
        ``terminal_list`` / ``terminal_read`` 看到终态。
        """
        with self._condition:
            if self._status not in _ACTIVE:
                return False
            self._observation.end_tracking("session_ended")
            self._end_reason = reason
            self._exit_code = exit_code
            self._status = status
            self._stream.finish()
            self._condition.notify_all()
        log.info(
            "terminal_session_ended",
            extra={
                "msg": "终端会话进入终态",
                "data": {
                    "session_id": self.session_id,
                    "terminal_session_id": self.terminal_session_id,
                    "status": status,
                    "reason": reason,
                    "exit_code": exit_code,
                },
            },
        )
        return True

    def wait_for_disposal(self) -> None:
        """仅供批量清理等待已有句柄持有者；普通回调或重复 close 不等待自身收尾。"""
        self._disposal_finished.wait()

    # ------------------------------------------------------------------ worker 事件

    def on_worker_event(self, event: Mapping[str, Any]) -> bool:
        """worker 读线程内调用：只做内存更新与唤醒；首次终态迁移返回 True（调用方负责清理）。"""
        kind = event.get("type")
        if kind == "output":
            return self._output(event)
        if kind == "history":
            with self._condition:
                if self._status in _ACTIVE:
                    self._observation.append_history(event["lines"])
                    self._condition.notify_all()
        elif kind == "screen":
            with self._condition:
                if self._status in _ACTIVE:
                    if self._observation.update_screen(event["screen"]):
                        buffer = self._observation.buffer
                        self._stream.publish("geometry", rows=buffer.rows, columns=buffer.columns)
                    self._condition.notify_all()
        elif kind == "shell":
            self._shell_event(event["event"])
        elif kind == "exit":
            reason = event["reason"]
            if reason == "exited":
                code = event.get("exit_code")
                return self.finish(
                    "exited", "shell_exited", code if isinstance(code, int) else None
                )
            log.warning(
                "terminal_session_worker_ended",
                extra={
                    "msg": "Terminal Worker 结束了会话",
                    "data": {
                        "terminal_session_id": self.terminal_session_id,
                        "reason": reason,
                        "message": event.get("message"),
                    },
                },
            )
            return self.finish("failed", _WORKER_EXIT_FAILURES[reason])
        elif kind == "disconnected":
            return self.finish("failed", "worker_disconnected")
        elif kind == "error":
            code = event.get("code")
            if code == "input_backpressure":
                # 写入已被接受、事后才在 worker 处因前台程序不读输入而排不进 PTY：
                # 用户与 Agent 的输入都可能是这一次，只能在面板上提示「部分输入未送达」，
                # Agent 从下一次观察里看到效果。
                log.warning(
                    "terminal_session_input_backpressure",
                    extra={
                        "msg": "前台程序未读取输入，worker 写入队列已满，本次输入被丢弃",
                        "data": {"terminal_session_id": self.terminal_session_id},
                    },
                )
                with self._condition:
                    self._stream.publish("input_rejected", reason="backpressure")
            elif code == "prefill_rejected":
                # 准入时粘贴模式开着、worker 写入时已关：用户恰好在两者之间按了回车，shell 收下了那一行。
                # 填入没有写进 PTY，撤掉「Agent 填过」的记账，界面不残留「待回车」；Agent 从下次观察看到。
                with self._condition:
                    dropped = self._observation.drop_agent_prefill()
                log.warning(
                    "terminal_agent_prefill_dropped",
                    extra={
                        "msg": "worker 写入时粘贴模式已关，Agent 的填入没有写进终端",
                        "data": {"terminal_session_id": self.terminal_session_id, "reset": dropped},
                    },
                )
                if dropped:
                    self.notify_changed()
            else:
                log.warning(
                    "terminal_session_worker_error",
                    extra={
                        "msg": "Terminal Worker 报告非致命错误",
                        "data": {
                            "terminal_session_id": self.terminal_session_id,
                            "code": code,
                            "message": event.get("message"),
                        },
                    },
                )
        return False

    def _shell_event(self, event: dict[str, Any]) -> None:
        with self._condition:
            if self._status not in _ACTIVE:
                return
            kind = self._observation.shell_event(event, last_input_by=self._last_input_by)
            self._condition.notify_all()
        if kind is None:
            return
        log.info(
            "terminal_shell_event",
            extra={
                "msg": "终端 shell 集成事件",
                "data": {
                    "kind": kind,
                    "session_id": self.session_id,
                    "terminal_session_id": self.terminal_session_id,
                    "command_number": self._observation.command_counter,
                    "reason": event.get("reason"),
                },
            },
        )
        # 任一集成事件都可能改变 integration 或 commandRunning（prompt 也会收敛未闭合的命令）。
        self.notify_changed()

    def _output(self, event: Mapping[str, Any]) -> bool:
        # 字节已在 worker 边界解码并校验（见 ``ProcessTerminalWorker._read_events``）。
        with self._condition:
            if self._status in _ACTIVE:
                self._stream.append(event["data"])
                self._observation.output_arrived()
                self._condition.notify_all()
        return False

    # ------------------------------------------------------------------ Agent 填入

    def prefill(
        self, command: str, *, run_id: int | None, tool_call_id: str, budget_chars: int
    ) -> TerminalObservationResult:
        """把一行命令填进空提示符，立即返回尾部观察；不执行、也不等输出。

        回车只能由用户按：填入后命令仍在提示符上，用户核对后自己决定是否运行。填入只以括号粘贴送达
        （准入要求粘贴模式已开，worker 写入时再守一次），shell 把它当一次粘贴插入、不触发按键绑定；
        回车、控制字符与空串在参数模型和 worker 两侧都被拒绝，也就不会提前结束粘贴包裹。这里不发等待：
        用户何时回车、是否运行，由之后的:meth:`read` 观察。

        异常:
            TerminalSessionStateError: 会话尚在握手或已结束。
            TerminalPrefillRejectedError: 该会话当前不满足填入条件（见 :meth:`_admit_prefill`）。
        """
        preview = command[:200]
        with self._condition:
            # 准入、入队与记账在同一把锁里：与 :meth:`user_input` 同一口径，入队成功后才记下「提示符上已有
            # 输入」并发标注；入队失败（背压、worker 已不在）时异常上抛、状态不变，也不会有用户按键插进准入
            # 与入队之间、和填入的命令拼在一起。入队非阻塞、不与读线程交互，可在锁内进行。
            self._admit_prefill()
            self._worker.write({"type": "prefill", "text": command})
            self._observation.note_agent_prefill()
            self._stream.publish("input_mark", by="agent")
            self._last_read = None
            log.info(
                "terminal_agent_prefill_accepted",
                extra={
                    "msg": "Agent 把一行命令填进终端提示符（不执行）",
                    "data": {
                        "session_id": self.session_id,
                        "run_id": run_id,
                        "terminal_session_id": self.terminal_session_id,
                        "tool_call_id": tool_call_id,
                        "command_preview": preview,
                    },
                },
            )
            last = self._observation.buffer.last_line
            result = self._build_result(
                last - Constant.Terminal.READ_DEFAULT_TAIL + 1,
                last,
                "tail",
                budget_chars=budget_chars,
                prefilled=preview,
            )
        # 「待回车」进了会话条目：锁外交给 service 重投影，界面据此展开终端面板。
        self.notify_changed()
        return result

    def notify_changed(self) -> None:
        """影响 snapshot 会话条目的变化（生命周期、集成）：交给 service 在锁外整表重投影该 Session。"""
        self._notify_sessions_changed(self.session_id)

    # ------------------------------------------------------------------ 输入仲裁

    def _user_typing(self) -> bool:
        return time.monotonic() - self._user_last_input < Constant.Terminal.USER_TYPING_IDLE_SECONDS

    @property
    def accepts_prefill(self) -> bool:
        """此刻能否填入（与 :meth:`prefill` 的准入同一条规则）：``terminal_write`` 挑空闲终端时用。"""
        with self._condition:
            return self._status == "running" and self._prompt_refusal() is None

    @property
    def settling_to_prompt(self) -> bool:
        """命令刚结束、提示符正在画：此刻还不能填，但马上就能（等法见 :meth:`wait_for_prompt`）。

        有集成、会话在运行、没有命令在执行，且要么还没收到提示符标记（``phase`` 为 unknown），要么到了
        提示符、这一行没人写过，只差行编辑器开启粘贴模式（zsh 的标记早于提示符展开与 ZLE 就绪）。用户正在
        这一行打字的终端不算。``terminal_write`` 据此先等它，不为几百毫秒的间隔多开一个终端。
        """
        with self._condition:
            observation = self._observation
            if self._status != "running" or observation.integration_status != "ready":
                return False
            if observation.phase == "unknown":
                return True
            return (
                observation.phase == "editing"
                and observation.prompt_input is None
                and not observation.buffer.bracketed_paste
            )

    @property
    def prefill_pending(self) -> bool:
        """Agent 填入的命令还停在提示符上、用户还没碰过（任意按键即接手）。"""
        with self._condition:
            return self._observation.prefill_pending

    def wait_for_prompt(
        self, timeout: float, is_cancelled: Callable[[], bool]
    ) -> Literal["settled", "timeout", "cancelled"]:
        """等新开的 shell 走到能填入的提示符，或确知走不到（集成不可用、会话结束）；不填入。

        刚握手完的 shell 还在跑启动脚本，集成尚未 ready、也不在提示符，立刻填入必被拒。到了提示符还要等
        行编辑器开启粘贴模式：zsh 的提示符标记在 precmd 里，早于提示符展开与 ZLE 就绪；最多再等
        ``PREFILL_PASTE_GRACE_SECONDS``，等不到说明这个 shell 不开粘贴模式。``settled`` 只说「不用再等」，
        能不能填仍由 :meth:`prefill` 的准入判定、给出准确原因。在会话锁上等，shell 与屏幕事件
        ``notify_all`` 唤醒，时间片只为复查取消与宽限到期（同 ``ObservedTerminal._wait``）。
        """
        now = time.monotonic()
        deadline = now + timeout
        paste_deadline: float | None = None
        with self._condition:
            while True:
                if is_cancelled():
                    return "cancelled"
                observation = self._observation
                now = time.monotonic()
                if self._status not in _ACTIVE or observation.integration_status in (
                    "unavailable",
                    "off",
                ):
                    return "settled"
                if self._status == "running" and observation.phase == "editing":
                    if observation.buffer.bracketed_paste:
                        return "settled"
                    if paste_deadline is None:
                        paste_deadline = now + Constant.Terminal.PREFILL_PASTE_GRACE_SECONDS
                    if now >= paste_deadline:
                        return "settled"
                if now >= deadline:
                    return "timeout"
                wake_at = deadline if paste_deadline is None else min(deadline, paste_deadline)
                self._condition.wait(min(wake_at - now, Constant.Terminal.WAIT_CANCEL_CHECK_SECONDS))

    def _admit_prefill(self) -> None:
        """持锁调用：判定这次填入能否落到提示符，不能时抛错；用户输入从不经过这里。

        会话须在运行（``starting`` 握手未完成、终态后 worker 已不接受输入），其余条件见
        :meth:`_prompt_refusal`。
        """
        if self._status != "running":
            raise TerminalSessionStateError(f"terminal session is {self._status}")
        reason = self._prompt_refusal()
        if reason is not None:
            raise TerminalPrefillRejectedError(reason)

    def _prompt_refusal(self) -> str | None:
        """持锁调用：提示符不接受填入的原因，接受时为 None。四个条件都是 shell 集成与观察给出的既有事实：

        - 没有 shell 集成就看不到提示符，无法确认行里是否为空；
        - 有命令在执行（或尚未回到提示符）时，填入会落进正在运行的程序；
        - 行编辑器没开粘贴模式时，填入只能以按键送达，用户若把可打印字符绑成执行，命令会在没人按回车
          时运行（新开的 zsh 在提示符标记之后、ZLE 就绪之前也是这样）；
        - 这个提示符出现后已经有输入（用户敲了半行，或同一提示符上已经填过一次）时再填会拼进已有
          内容。最后一条也覆盖了旧的幂等缓存：同一个提示符至多填一次。
        """
        if self._observation.integration_status != "ready":
            return "this shell has no shell integration, so its prompt cannot be detected"
        # 有命令在执行时 phase 必为 executing，这一条同时覆盖「命令在跑」与「尚未回到提示符」。
        if self._observation.phase != "editing":
            return "a command is running in this terminal (or it is not at its prompt)"
        if not self._observation.buffer.bracketed_paste:
            return (
                "this shell has bracketed paste off, so a filled command could run through the "
                "user's key bindings"
            )
        if self._observation.prompt_input == "user":
            return "the user is typing at this prompt"
        if self._observation.prompt_input is not None:
            return "you already filled a command at this prompt"
        return None

    def user_input(self, data: bytes) -> UserInputResult:
        """用户原始按键：只做内存更新与非阻塞入队；从不因 Agent 被拒。要拿会话锁，WS 路由经
        ``asyncio.to_thread`` 调用（工具线程可能在同一把锁里跑 Agent 的正则）。

        先入队、成功后才记录按键时间、来源与输入标注：背压（``TerminalWorkerBackpressureError``，
        抛给调用方提示）或 worker 已不在时按键没有送达，状态必须保持原样。入队非阻塞、不与读线程
        交互，可在锁内进行。``starting`` 时照常入队，握手后按序发出。worker 已退出、读线程尚未补发
        ``disconnected`` 的瞬间按会话已结束回报，不让按键无声消失。
        """
        with self._condition:
            if self._status not in _ACTIVE:
                return "session_ended"
            was_pending = self._observation.prefill_pending
            try:
                self._worker.write(
                    {"type": "raw", "data_base64": base64.b64encode(data).decode("ascii")}
                )
            except TerminalWorkerUnavailableError:
                return "session_ended"
            self._user_marks.record(self._observation.buffer)
            self._observation.note_user_input(data)
            self._user_last_input = time.monotonic()
            self._last_input_by = "user"
        # 用户接手了 Agent 填入的那一行：「待回车」只在这一下翻转，之后的按键不再重投影。
        if was_pending:
            self.notify_changed()
        return "accepted"

    def resize(self, rows: int, columns: int) -> None:
        """与用户按键同一条有序队列；``starting`` 时照常入队，握手后按序发出。"""
        with self._condition:
            if self._status not in _ACTIVE:
                raise TerminalSessionStateError(f"terminal session is {self._status}")
            worker = self._worker
        worker.resize(rows, columns)

    def _facts(self) -> TerminalFacts:
        """持锁调用：渲染所需的会话侧事实。"""
        return TerminalFacts(
            terminal_id=self.terminal_session_id,
            kind="session",
            status=self._status,
            ended=self._status not in _ACTIVE,
            end_reason=self._end_reason,
            exit_code=self._exit_code,
            user_typing=self._user_typing(),
            user_marks=self._user_marks.lines,
            user_typed_in_screen=self._user_marks.in_screen,
        )

    def _is_active(self) -> bool:
        """持锁调用：会话仍在产出（starting / running）。"""
        return self._status in _ACTIVE

    def _on_delivered(self) -> None:
        """持锁调用：一次观察交付后清空用户输入标注。"""
        self._user_marks = _UserInputMarks()

    # ------------------------------------------------------------------ 只读投影

    def snapshot(self) -> TerminalSessionSnapshot:
        with self._condition:
            return TerminalSessionSnapshot(
                terminal_session_id=self.terminal_session_id,
                shell_kind=self.spec.kind,
                created_at=self.created_at,
                status=self._status,
                end_reason=self._end_reason,
                exit_code=self._exit_code,
                integration=self._observation.integration_status,
                command_running=self._observation.active_command is not None,
                prefill_pending=self._observation.prefill_pending,
                summary=render_terminal_summary(self._facts(), self._observation),
            )

    def subscribe(self, after_seq: int | None, loop: Any) -> TerminalStreamAttachment:
        with self._condition:
            buffer = self._observation.buffer
            return self._stream.attach(
                after_seq, loop, status=self._status, rows=buffer.rows, columns=buffer.columns
            )

    def unsubscribe(self, subscription: Any) -> None:
        with self._condition:
            self._stream.detach(subscription)

    def resync_event(self, after_seq: int | None) -> dict[str, object]:
        with self._condition:
            return self._stream.resync_event(after_seq)
