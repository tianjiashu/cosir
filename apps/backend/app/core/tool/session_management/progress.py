"""同工作区一个 Session 的进度摘要：它此刻在做什么、最近几步做了什么，供 ``session_list`` / ``session_read``
给模型看。

为什么要单独一份投影：Run 状态只说「在跑」，读者要决定等、追加指示还是停掉，需要知道它卡在哪一步。
投影随读者而变：只有读者直接派生的 Session 落定时会汇报给读者（``reporting`` 只报给 ``deriver_session_id``），
「会汇报给你、去等」的提示只能给它们，对孙辈和侧栏里的其他会话说了，读者会一直等下去。
对照 Claude Code 的 ``list_events``（读整段原文、工具调用只剩名字、工具结果也计入条数），这里按「步」
压缩：一条助手行连同它这批工具调用的结局算一步，输入行算一步，通知不算；不给推理原文与工具结果正文。

事实源只读持久化事实：context 行（``SessionContextCrud.list_recent_run_rows``）、Run 记录、外部队列，
以及它交出去还没了结的工作（``OutstandingWork``）；不读 Transport 快照（那是前端投影缓存）。投影本身
（:meth:`SessionProgress.from_facts`）是纯函数，读取在 :meth:`SessionProgress.read` 一处。

时长按墙钟现算（工具在调用时刻给模型看，不进任何投影或持久化）。
"""

from __future__ import annotations

import json
from dataclasses import dataclass
from datetime import datetime
from typing import Any, cast

from app.common.datetime_utils import utc_now
from app.core.orchestration.outstanding_work import OutstandingWork
from app.core.workflow.auto_run_budget import AutoRunBudget
from app.core.workflow.run_outcome_for_model import describe_run_end
from app.models.message_context.message_metadata.tool_message_metadata import ToolMessageMetadata
from app.models.message_context.message_metadata.user_message_metadata import UserMessageMetadata
from app.models.message_context.session_context import SessionContextRecord
from app.models.run.run_opener import RunOpener
from app.models.run.run_record import RunRecord
from app.models.run.run_status import ACTIVE_RUN_STATUSES, RunStatus
from app.models.session.session_kind import SessionType
from app.models.session.session_record import SessionRecord
from app.service.depends import (
    get_session_context_crud,
    get_session_message_queue,
    get_session_service,
)

# 每步最多读多少行：一步是一条助手行加它这批工具的结果行。一批很宽时更早的步会被挤出窗口，
# 只是少显示几步，不影响「此刻」——「此刻」只看最后几行。
_ROWS_PER_STEP = 6
_TEXT_LIMIT = 160
_ARGS_LIMIT = 100
_KIND_LABELS = {
    SessionType.USER: "conversation",
    SessionType.USER_FORK: "conversation forked by the user",
    SessionType.DELEGATED: "delegated child agent",
}
_UNTITLED = "(untitled)"
_CALL_STATUS = {
    "completed": "ok",
    "failed": "failed",
    "cancelled": "cancelled",
    "running": "running",
}


@dataclass(frozen=True)
class SessionProgress:
    """一个 Session 此刻对某个读者的进度摘要；``status`` 为 ``None`` 表示还没开出第一个 Run。"""

    session_id: int
    name: str
    kind: str
    status: str | None
    elapsed: str | None
    now: str
    steps: tuple[str, ...]
    queued: int
    final_output: str | None
    end_reason: str | None
    # 最近几步之前还有没显示的步：模型据此知道看到的不是全部（不计总数，那要多读整段历史）。
    earlier_hidden: bool = False
    # 活动中的 Run 由用户输入开启：用户正在侧栏里直接和它对话，这次 Run 是用户的、不会汇报给派生方。
    # 只标注、不拦停止：派生方据此自己判断别去打扰。
    user_driven: bool = False
    # 读者直接派生了它：它的 Run 落定时会汇报给读者。
    reports_to_reader: bool = False
    # Run 已落定、但它交出去的工作还在跑（``OutstandingWork``）：它交过的只是中间结果，那些工作结束后它会再跑、
    # 再汇报。读者据此知道还没完，不把落定当成做完。
    running_below: tuple[str, ...] = ()
    # 下面的工作回来时它会不会自己接着跑（``AutoRunBudget``）；不会时它交过的是「已暂停」，读者等它也等不来。
    resumes: bool = True

    @classmethod
    def read(cls, session: SessionRecord, *, steps: int, reader_id: int) -> SessionProgress:
        """读取 ``session`` 的进度事实并按读者 ``reader_id`` 投影；``steps`` 为 0 时只读「此刻」需要的最后几行。"""
        run = get_session_service().require_current_run(session.id)
        window = max(steps, 1) * _ROWS_PER_STEP
        rows = get_session_context_crud().list_recent_run_rows(session.id, window)
        queued = len(get_session_message_queue().pending_nowait(session.id))
        waiting_on: list[str] = []
        running_below: tuple[str, ...] = ()
        resumes = True
        if run is not None and run.status == RunStatus.SUSPENDED.value:
            waiting_on = cls._waiting_on(session.id)
        elif run is not None and run.status not in ACTIVE_RUN_STATUSES:
            running_below = tuple(OutstandingWork.of(session.id).labels)
            resumes = not running_below or AutoRunBudget.read(session.id).resumes
        # 只对活动 Run 有意义：落定的 Run 不管是谁开的，此刻都没人在用它。
        user_driven = (
            run is not None
            and run.status in ACTIVE_RUN_STATUSES
            and run.opened_by is RunOpener.USER
        )
        return cls.from_facts(
            session,
            run,
            rows,
            queued=queued,
            waiting_on=waiting_on,
            steps=steps,
            now=utc_now(),
            window_full=len(rows) == window,
            user_driven=user_driven,
            reader_id=reader_id,
            running_below=running_below,
            resumes=resumes,
        )

    @classmethod
    def from_facts(
        cls,
        session: SessionRecord,
        run: RunRecord | None,
        rows: list[SessionContextRecord],
        *,
        queued: int,
        waiting_on: list[str],
        steps: int,
        now: datetime,
        reader_id: int,
        window_full: bool = False,
        user_driven: bool = False,
        running_below: tuple[str, ...] = (),
        resumes: bool = True,
    ) -> SessionProgress:
        """纯投影：``rows`` 是按序号升序的尾部行，``waiting_on`` 是挂起时它在等的东西（已写成短语）；
        ``window_full`` 表示尾部窗口读满了，窗口之前可能还有更早的步。"""
        results = cls._call_results(rows)
        running = run is not None and run.status == RunStatus.RUNNING.value
        last_assistant = cls._last_assistant_index(rows)
        entries: list[str] = []
        for index, row in enumerate(rows):
            entry = cls._step(row, results, live=running and index == last_assistant)
            if entry is not None:
                entries.append(entry)
        terminal = run is not None and run.status not in ACTIVE_RUN_STATUSES
        return cls(
            session_id=session.id,
            name=session.title or _UNTITLED,
            kind=_KIND_LABELS[session.session_type],
            status=None if run is None else run.status,
            elapsed=None if run is None else cls._elapsed(run, now),
            now=cls._now_line(run, rows, results, last_assistant, waiting_on),
            steps=tuple(entries[-steps:]) if steps > 0 else (),
            queued=queued,
            final_output=run.final_output if terminal and run is not None else None,
            end_reason=describe_run_end(run.end_reason)
            if terminal and run is not None and run.status != RunStatus.COMPLETED.value
            else None,
            earlier_hidden=steps > 0 and (len(entries) > steps or window_full),
            user_driven=user_driven,
            reports_to_reader=session.derived_by(reader_id),
            running_below=running_below,
            resumes=resumes,
        )

    def summary_line(self, *, derived_by: int | None = None) -> str:
        """``session_list`` 的一行：id、名字、类型、状态与此刻；``derived_by`` 是不是调用方派生时它的派生方。"""
        state = "not started" if self.status is None else self.status
        if self.elapsed is not None:
            state = f"{state} {self.elapsed}"
        kind = self.kind if derived_by is None else f"{self.kind}, derived by #{derived_by}"
        line = f"#{self.session_id} {self.name} ({kind}) — {state} — {self.now}"
        if self.user_driven:
            line = f"{line}; the user is talking to it directly"
        return f"{line}; {self.queued} queued" if self.queued else line

    def render(self) -> str:
        """``session_read`` 的正文：状态、此刻、排队、最近几步与（落定后的）最终输出。"""
        state = "not started yet" if self.status is None else self.status
        if self.elapsed is not None:
            state = f"{state} ({self.elapsed})"
        lines = [
            f"session {self.session_id} {self.name} ({self.kind})",
            f"status: {state}",
            f"now: {self.now}",
        ]
        if self.user_driven:
            lines.append(
                "user: the user is working in it directly; this run is theirs and will not report to you, "
                "so do not wait for it"
            )
        if self.end_reason:
            lines.append(f"end reason: {self.end_reason}")
        if self.queued:
            lines.append(f"queued: {self.queued} message(s) not yet taken in")
        if self.steps:
            heading = (
                f"last {len(self.steps)} steps, older ones not shown"
                if self.earlier_hidden
                else "all steps"
            )
            lines.append(f"recent steps ({heading}; oldest first):")
            lines.extend(f"- {step}" for step in self.steps)
        if self.final_output:
            lines.extend(["final output:", self.final_output])
        if self.running_below and not self.resumes:
            running = ", ".join(self.running_below)
            lines.append(
                f"next: this run ended with work of its own still running ({running}), but it will not "
                "resume on its own (its last run failed or its automatic runs are used up), so nothing more "
                "arrives from it; to have it continue, tell it with session_send"
                + ("; to drop that work, stop it with session_stop" if self.reports_to_reader else "")
            )
        elif self.running_below:
            running = ", ".join(self.running_below)
            lines.append(
                f"next: this run ended with work of its own still running ({running}); it runs again and "
                "reports back to you when that work finishes, so its output above may be interim; to wait "
                "for it, use wait_messages instead of reading again"
                if self.reports_to_reader
                else f"next: this run ended with work of its own still running ({running}); it does not "
                "report to you; if you need its result, ask it with session_send"
            )
        elif self._still_running():
            lines.append(
                "next: it reports back to you when this run ends; to wait for it, use wait_messages "
                "instead of reading again"
                if self.reports_to_reader
                else "next: it does not report to you; if you need its result, ask it with session_send"
            )
        return "\n".join(lines)

    def _still_running(self) -> bool:
        """Run 未开出或仍在活动，且不是用户的 Run：结果还没出来，读者要知道接下来怎么拿到它。

        防轮询只靠这句固定提示、不记读取时间：模型反复读多半是怕错过结果，在它读完结果、决定下一步的
        那一刻告诉它「会主动汇报」比写在工具描述里管用；不会汇报给读者的（孙辈、侧栏里的其他会话）改说
        去要，否则读者会一直等。用户的 Run 不汇报（``reporting``），由 ``user`` 一行说别等。
        """
        pending = self.status is None or self.status in ACTIVE_RUN_STATUSES
        return pending and not self.user_driven

    @staticmethod
    def _waiting_on(session_id: int) -> list[str]:
        """挂起时它在等的东西：与 ``wait_messages`` 同一口径（``OutstandingWork``，派生 Session 逐层判定）。"""
        work = OutstandingWork.of(session_id)
        return [
            *(f"background command: {label}" for label in work.commands),
            *(f"derived session: {session.title}" for session in work.sessions),
        ]

    @staticmethod
    def _call_results(rows: list[SessionContextRecord]) -> dict[str, ToolMessageMetadata]:
        return {
            str(row.message.get("tool_call_id")): cast(ToolMessageMetadata, row.metadata)
            for row in rows
            if row.message["role"] == "tool"
        }

    @staticmethod
    def _last_assistant_index(rows: list[SessionContextRecord]) -> int | None:
        for index in range(len(rows) - 1, -1, -1):
            if rows[index].message["role"] == "assistant":
                return index
        return None

    @classmethod
    def _step(
        cls, row: SessionContextRecord, results: dict[str, ToolMessageMetadata], *, live: bool
    ) -> str | None:
        """一行投影成一步；工具结果行折进发起它的助手行，通知与工具图片不算一步。"""
        role = row.message["role"]
        if role == "assistant":
            message = cast(dict[str, Any], row.message)
            parts: list[str] = []
            text = cls._clip(message.get("content"), _TEXT_LIMIT)
            if not row.include_in_context:
                parts.append("writing a reply…" if live else "interrupted output")
                if text:
                    parts.append(f'"{text}"')
            elif text:
                parts.append(f'said "{text}"')
            for call in message.get("tool_calls") or []:
                parts.append(cls._call_line(call, results.get(call["id"]), live=live))
            return "; ".join(parts) if parts else None
        if role == "user":
            metadata = cast(UserMessageMetadata, row.metadata)
            text = cls._clip(row.message.get("content"), _TEXT_LIMIT)
            if metadata.from_user:
                return f'user said "{text}"'
            if metadata.origin is not None:
                return f'assignment from {metadata.origin.name}: "{text}"'
            if metadata.kind == "agent_message" and metadata.source is not None:
                return f'message from {metadata.source.name}: "{text}"'
            if metadata.kind == "background_result":
                return "a background command result arrived"
        return None

    @classmethod
    def _call_line(
        cls, call: dict[str, Any], result: ToolMessageMetadata | None, *, live: bool
    ) -> str:
        function = call["function"]
        target = f"{function['name']}({cls._args_summary(function.get('arguments'))})"
        if result is None:
            return f"{target} → {'running' if live else 'no result'}"
        if result.status == "pending":
            return f"{target} → {'running in background' if result.background else 'waiting for a decision'}"
        return f"{target} → {_CALL_STATUS.get(result.status, result.status)}"

    @classmethod
    def _now_line(
        cls,
        run: RunRecord | None,
        rows: list[SessionContextRecord],
        results: dict[str, ToolMessageMetadata],
        last_assistant: int | None,
        waiting_on: list[str],
    ) -> str:
        if run is None:
            return "waiting for its first run to start"
        if run.status == RunStatus.SUSPENDED.value:
            return (
                f"paused, waiting for {', '.join(waiting_on)}"
                if waiting_on
                else "paused, waiting for messages"
            )
        if run.status != RunStatus.RUNNING.value:
            return "idle (run ended)"
        # 最后一条助手行之后只跟着它这批工具的结果行时，它就是当前这一步；之后又并入了输入，就是在等
        # 下一次模型请求。
        current = last_assistant is not None and all(
            row.message["role"] == "tool" for row in rows[last_assistant + 1 :]
        )
        if not current:
            return "waiting for the model"
        row = rows[cast(int, last_assistant)]
        if not row.include_in_context:
            return "writing a reply"
        calls = cast(dict[str, Any], row.message).get("tool_calls") or []
        open_calls = [call["function"]["name"] for call in calls if call["id"] not in results]
        if open_calls:
            return f"running tools: {', '.join(open_calls)}"
        return "waiting for the model"

    @classmethod
    def _args_summary(cls, arguments: object) -> str:
        """参数摘要：工具自己的 ``intent`` 优先（终端命令、页面脚本），否则紧凑 JSON 截断。"""
        if not isinstance(arguments, str):
            return ""
        try:
            parsed = json.loads(arguments)
        except json.JSONDecodeError:
            return cls._clip(arguments, _ARGS_LIMIT)
        if isinstance(parsed, dict) and isinstance(parsed.get("intent"), str):
            return cls._clip(parsed["intent"], _ARGS_LIMIT)
        return cls._clip(json.dumps(parsed, ensure_ascii=False, separators=(",", ":")), _ARGS_LIMIT)

    @staticmethod
    def _clip(value: object, limit: int) -> str:
        if not isinstance(value, str):
            return ""
        text = " ".join(value.split())
        return text if len(text) <= limit else f"{text[: limit - 1]}…"

    @staticmethod
    def _elapsed(run: RunRecord, now: datetime) -> str:
        """活动 Run 说已运行多久，落定的说用了多久（到终态时刻）。"""
        end = run.ended_at or now
        seconds = max(int((end - run.created_at).total_seconds()), 0)
        minutes, seconds = divmod(seconds, 60)
        hours, minutes = divmod(minutes, 60)
        text = (
            f"{hours}h{minutes}m"
            if hours
            else f"{minutes}m{seconds}s"
            if minutes
            else f"{seconds}s"
        )
        return f"for {text}" if run.status in ACTIVE_RUN_STATUSES else f"took {text}"
