"""单次工具调用的进程内取消信号；不拥有持久状态，也不决定工具调用终态。"""

from __future__ import annotations

import threading

from app.common.config.logging.logger import log
from app.core.workflow.cancel.run_cancellation_registry import cancellation_registry
from app.core.workflow.cancel.stop_cause import StopCause


class ToolCallCancellationRegistry:
    """记录「某 Session 当前执行中的某次工具调用应停止」的信号。

    与 Session 级取消（``run_cancellation_registry``）职责不同：Session 级取消让整个当前
    执行停下，本注册表只中止**一次工具调用**，Run 与 Agent 在其后继续。同一批并行工具调用中只有
    被点名的那一个停止。

    键是 ``(session_id, tool_call_id)``，与 Session 级取消一样按 Session 而不是 Run 寻址：同一 Session 同时
    只有一个执行者，命中的永远是当前执行，HTTP 入口也不必先把 Session 解析成 run_id。信号生命周期
    由执行方保证：单次调用结束时经 :meth:`clear` 释放，执行收尾时经 :meth:`clear_session` 兜底回收
    「点名了已结束的调用」这类不会再被消费的信号，否则会命中下一个执行里恰好同名的调用。

    本类只表达运行时控制信号：工具是否真的被中断、调用终态，仍由工具执行层产出的
    ``ToolObservation`` 与 Run 事实承载。

    它同时登记每个 Session「此刻在执行哪次调用」（执行器在 handler 前后登记与释放）：一批调用逐个执行，
    同一 Session 同时至多一个。点名停止只对它与已登记后台作业的调用有效，「立即发送」也凭它找到要打断
    的调用——否则对没开始或不存在的调用打信号会被受理却无人消费。
    """

    def __init__(self) -> None:
        self._lock = threading.Lock()
        # 被点名停止的调用 → 停止原因：取消结果据它告诉模型是谁停的（见 ``StopCause``）。
        self._cancelled_calls: dict[tuple[int, str], StopCause] = {}
        self._running: dict[int, str] = {}

    def begin(self, session_id: int, tool_call_id: str) -> None:
        """执行器即将调用 handler：登记为本 Session 当前执行中的调用。"""
        with self._lock:
            self._running[session_id] = tool_call_id

    def running_call(self, session_id: int) -> str | None:
        """本 Session 当前执行中的调用；没有时为 ``None``。"""
        with self._lock:
            return self._running.get(session_id)

    def mark_cancelled(self, session_id: int, tool_call_id: str, cause: StopCause) -> bool:
        """记录取消意图与原因；返回是否为新标记（已标记过时为 ``False``，原因不覆盖）。可从工具线程调用。"""
        key = (session_id, tool_call_id)
        with self._lock:
            if key in self._cancelled_calls:
                return False
            self._cancelled_calls[key] = cause
        log.info(
            "tool_call_cancellation_marked",
            extra={
                "msg": "工具调用取消信号已登记",
                "data": {"session_id": session_id, "tool_call_id": tool_call_id, "cause": cause},
            },
        )
        return True

    def cause(self, session_id: int, tool_call_id: str) -> StopCause | None:
        """这次调用被点名停止的原因；没有被点名时为 ``None``。"""
        with self._lock:
            return self._cancelled_calls.get((session_id, tool_call_id))

    def clear(self, session_id: int, tool_call_id: str) -> None:
        """单次调用结束时释放它的信号与执行中登记；重复清理安全。"""
        with self._lock:
            self._cancelled_calls.pop((session_id, tool_call_id), None)
            if self._running.get(session_id) == tool_call_id:
                del self._running[session_id]

    def clear_session(self, session_id: int) -> None:
        """执行收尾时回收该 Session 遗留的全部工具级信号；只记清理条数，不记调用 id 列表。"""
        with self._lock:
            removed = [key for key in self._cancelled_calls if key[0] == session_id]
            for key in removed:
                del self._cancelled_calls[key]
            self._running.pop(session_id, None)
        if removed:
            log.info(
                "tool_call_cancellation_session_cleared",
                extra={
                    "msg": "执行收尾时清理了遗留的工具级取消信号",
                    "data": {"session_id": session_id, "cleared_count": len(removed)},
                },
            )


tool_call_cancellation_registry = ToolCallCancellationRegistry()


def call_stop_cause(session_id: int, tool_call_id: str) -> StopCause | None:
    """这次调用该不该停、为什么：被单独点名停止时取那次的原因，否则取 Session 停止信号的原因；
    都没有时为 ``None``。

    给在工具线程里长时间等待的 thread 工具轮询用：执行器只在 handler 执行前检查一次，等待期间
    到达的取消（两类信号任一）只能靠工具自己现读这里发现。点名停止优先：它是针对这次调用的明确动作。
    """

    cause = tool_call_cancellation_registry.cause(session_id, tool_call_id)
    if cause is not None:
        return cause
    reason = cancellation_registry.reason(session_id)
    return None if reason is None else StopCause.of_session(reason)
