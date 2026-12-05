"""待批准请求这份事实的登记与决定：登记、决定、按原因取消，以及给 snapshot 与状态推送的只读视图。

不解析会话树、不停驱动：那是 ``PendingTerminalApproval.admit`` / ``supersede`` 的事，这里只管请求本身。
"""

from __future__ import annotations

import secrets
from collections import Counter
from collections.abc import Callable
from concurrent.futures import ThreadPoolExecutor
from threading import RLock
from typing import Literal

from app.common.config.logging.logger import log
from app.core.tool.terminal_approval.pending_terminal_approval import PendingTerminalApproval
from app.core.workflow.cancel.stop_cause import StopCause
from app.models.session.session_command_errors import SessionCommandConflictError
from app.models.terminal_permissions import TerminalEscalation


class TerminalApprovalRegistry:
    """登记先于通知，锁外发布；snapshot 读取不反向持有 registry 锁。

    变化经单线程通知执行器回调监听方（同 ``command_results``）：监听方要重投影快照、推送状态（读库），而变化
    可能发生在事件循环上（新输入取代批准、用户停止），在调用方线程同步回调就把读库带上了事件循环。单线程
    保证通知按发生顺序到达。
    """

    def __init__(self) -> None:
        self._lock = RLock()
        self._pending: dict[str, PendingTerminalApproval] = {}
        self._listener: Callable[[int], None] | None = None
        self._notifier = ThreadPoolExecutor(
            max_workers=1, thread_name_prefix="terminal-approval-notify"
        )

    def set_listener(self, listener: Callable[[int], None] | None) -> None:
        self._listener = listener

    def request(
        self,
        *,
        origin_session_id: int,
        display_session_id: int,
        run_id: int,
        tool_call_id: str,
        command: str,
        shell: str,
        cwd: str,
        intent: str,
        escalation: TerminalEscalation,
        origin_title: str,
    ) -> PendingTerminalApproval:
        """登记一次批准；调用方已持显示会话闸门并做完让位判定（``PendingTerminalApproval.admit``）。"""
        request = PendingTerminalApproval(
            request_id=secrets.token_hex(16),
            origin_session_id=origin_session_id,
            display_session_id=display_session_id,
            run_id=run_id,
            tool_call_id=tool_call_id,
            command=command,
            shell=shell,
            cwd=cwd,
            intent=intent,
            escalation=escalation,
            origin_title=origin_title,
        )
        with self._lock:
            self._pending[request.request_id] = request
        self._changed(request, "requested")
        return request

    def decide(
        self, display_session_id: int, request_id: str, decision: Literal["approve", "reject"]
    ) -> None:
        with self._lock:
            request = self._pending.get(request_id)
            if (
                request is None
                or request.display_session_id != display_session_id
                or request.decision is not None
            ):
                raise SessionCommandConflictError("TERMINAL_APPROVAL_EXPIRED", "这次终端批准已失效")
            request.decision = decision
            self._pending.pop(request_id)
            request.ready.set()
        self._changed(request, decision)

    def cancel(self, request: PendingTerminalApproval, cause: StopCause) -> bool:
        with self._lock:
            if self._pending.pop(request.request_id, None) is None:
                return False
            request.decision = "cancelled"
            request.cancel_cause = cause
            request.ready.set()
        self._changed(request, "cancelled")
        return True

    def cancel_originated(self, session_id: int, cause: StopCause) -> None:
        """撤销这个会话自己发起的批准（用户停止、删除）；子 Agent 显示在它页面上的不动。"""
        with self._lock:
            requests = [r for r in self._pending.values() if r.origin_session_id == session_id]
        for request in requests:
            self.cancel(request, cause)

    def cancel_call(self, session_id: int, tool_call_id: str, cause: StopCause) -> bool:
        with self._lock:
            requests = [
                r
                for r in self._pending.values()
                if r.origin_session_id == session_id and r.tool_call_id == tool_call_id
            ]
        cancelled = False
        for request in requests:
            cancelled = self.cancel(request, cause) or cancelled
        return cancelled

    def close(self) -> None:
        with self._lock:
            requests = list(self._pending.values())
        for request in requests:
            self.cancel(request, StopCause.SHUTDOWN)

    def discard(self, request: PendingTerminalApproval) -> None:
        """原调用异常退出时拿掉它还挂着的批准卡；正常收尾后是空操作。没有人再读结果，所以不记原因。"""
        with self._lock:
            if self._pending.pop(request.request_id, None) is None:
                return
        self._changed(request, "discarded")

    def views(self, display_session_id: int) -> list[dict[str, object]]:
        with self._lock:
            return [
                r.view()
                for r in self._pending.values()
                if r.display_session_id == display_session_id
            ]

    def displayed(self, session_id: int) -> tuple[PendingTerminalApproval, ...]:
        """返回此页面仍在等待的原调用；调用方按共享 Session 闸门协调输入和批准。"""
        with self._lock:
            return tuple(r for r in self._pending.values() if r.display_session_id == session_id)

    def displayed_counts(self) -> Counter[int]:
        """各会话页上等待的批准数，供 Session 状态整表计入「等你操作」。"""
        with self._lock:
            return Counter(r.display_session_id for r in self._pending.values())

    def _changed(self, request: PendingTerminalApproval, outcome: str) -> None:
        log.info(
            "terminal_approval_changed",
            extra={
                "msg": "终端执行批准状态变化",
                "data": {
                    "request_id": request.request_id,
                    "session_id": request.origin_session_id,
                    "run_id": request.run_id,
                    "tool_call_id": request.tool_call_id,
                    "outcome": outcome,
                    "cancel_cause": request.cancel_cause,
                },
            },
        )
        listener = self._listener
        if listener is None:
            return

        def notify() -> None:
            try:
                listener(request.display_session_id)
            except Exception:
                log.exception(
                    "terminal_approval_projection_failed",
                    extra={
                        "msg": "终端批准变化投影失败",
                        "data": {
                            "session_id": request.display_session_id,
                            "request_id": request.request_id,
                        },
                    },
                )

        self._notifier.submit(notify)


terminal_approvals = TerminalApprovalRegistry()
