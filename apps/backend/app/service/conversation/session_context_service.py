"""Session context 的跨行用例：观测读取、占位查询与结算、工具调用闭合、撤回目标定位。

行级读写与固定系统提示词归 ``ContextStore``；本服务只编排「跨多行、跨 Run 或跨 Session」的用例。
"""

from __future__ import annotations

import dataclasses
from collections.abc import Mapping
from datetime import UTC, datetime
from typing import cast

from sqlalchemy.orm import Session as DbSession

from app.core.context.context_entry import ContextEntry
from app.core.context.context_store import (
    ContextStore,
)
from app.core.context.tool_call_closure import (
    build_placeholder_tool_message,
    plan_tool_call_closures,
)
from app.core.workflow.message_queue.message_bodies.background_result import BackgroundResultBody
from app.models.enums.tool_call_status import ToolCallEventStatus
from app.models.message_context.message_metadata.base.message_kinds import PRESENTED_INPUT_KINDS
from app.models.message_context.message_metadata.tool_message_metadata import ToolMessageMetadata
from app.models.message_context.message_metadata.user_message_metadata import UserMessageMetadata
from app.models.message_context.session_context import SessionContextRecord
from app.service.conversation.session_observation import SessionObservation
from app.storage.crud.run_crud import RunCrud
from app.storage.crud.session_context_crud import SessionContextCrud
from app.storage.crud.session_crud import SessionCrud


class SessionContextService:
    """Session 级有序 context 的跨行用例。

    以 ``session_contexts`` 表为唯一持久化事实源，每条完整消息占一行；
    ``RuntimeMessageContextManager`` 持有 Session 级内存工作副本，并经 ``ContextStore``
    读写持久化记录；观测页读取存储记录，不读取或替代运行时工作副本。

    职责边界：
    - 负责：观测口径读取、后台与 HITL 占位的查询与结算、为指定 Run 补工具中断占位、撤回目标定位。
      撤回本身归 ``turn_withdrawal_service``；fork 的切点与历史复制归 ``ForkSource``，由
      ``SessionService`` 在分叉事务里直接调用。
    - 不负责：单行追加与替换、序号推进、固定系统提示词（由 ``ContextStore`` 负责），
      消息内容语义校验与压缩策略（由上下文管理器负责）。
    """

    def __init__(self) -> None:
        """绑定 context CRUD、跨 Session/Run 读取所需 CRUD 与行级 store。"""

        self._crud = SessionContextCrud()
        self._session_crud = SessionCrud()
        self._run_crud = RunCrud()
        self._store = ContextStore()

    def observe_session(self, session_id: int, *, turn: int | None = None) -> SessionObservation:
        """读取会话观测页的内容：全部消息行（保留全部存储标记状态）与运行节点；指定回合时只看这一回合。

        总是读整个 Session 再裁剪：工具名要从发起调用的那一行取，回合的时间窗要看下一个回合的
        第一行，两者都可能不在所选回合里。

        异常:
            KeyError: Session 不存在（映射 404）。
        """
        return SessionObservation.build(
            self._session_crud.get(session_id).title,
            self._crud.get_for_observation(session_id),
            self._run_crud.list_by_session(session_id),
            turn,
        )

    def claimed_decisions(self, session_id: int) -> list[str]:
        """筛出仍为 ``running`` 的未结算占位，供 Run 失败时中断收尾；不含 ``pending`` 的后台占位。

        名称不代表当前决定流程：决定并入时直接结算为 ``completed``，不能据此给 HITL 增加重放执行阶段。
        """
        return [
            str(record.message["tool_call_id"])
            for record in self._crud.list_unsettled_placeholders(session_id)
            if cast(ToolMessageMetadata, record.metadata).status == "running"
        ]

    def settle_placeholders(
        self,
        session_id: int | None,
        tool_call_ids: frozenset[str] | None,
        status: ToolCallEventStatus,
        cancel_reason: str | None,
        *,
        exclude: frozenset[tuple[int, str]] = frozenset(),
        displays: dict[str, dict[str, object] | None] | None = None,
    ) -> list[SessionContextRecord]:
        """把 ``pending`` 的后台占位及仍为 ``running`` 的占位推到终态，返回实际改写的行（新 metadata）。

        不结算 ``pending`` 且无后台记录的用户等待占位；否则重启会误把挂起 Run 的提问作废。需作废的
        提问由调用方点名交给 ``expire_awaiting_decisions``，查询范围归 ``list_unsettled_placeholders``。

        Run 之外的结算（撤销、重启）走这里；Run 内的结论并入由 workflow 经 context manager 结算。
        ``session_id`` 为 ``None`` 表示全部 Session，``tool_call_ids`` 为 ``None`` 表示不按调用过滤，
        ``exclude`` 里的调用不动（结论已在队列里，占位归那条结论结算）。只改 metadata、不改正文与
        可见性：占位仍是这次调用在模型协议上的结果。已到终态的行不动，迟到的结算因此幂等。
        ``displays`` 的非空项是执行器取消后的最终部分结果；缺失时保留此前展示。
        """

        settled: list[SessionContextRecord] = []
        ended_at = datetime.now(UTC).isoformat()
        for record in self._crud.list_unsettled_placeholders(session_id):
            tool_call_id = record.message.get("tool_call_id")
            if tool_call_ids is not None and tool_call_id not in tool_call_ids:
                continue
            if (record.session_id, tool_call_id) in exclude:
                continue
            previous = cast(ToolMessageMetadata, record.metadata)
            metadata = ToolMessageMetadata(
                status=status,
                cancel_reason=cancel_reason,
                display_data=(displays or {}).get(str(tool_call_id)),
                background=previous.background.model_copy(update={"ended_at": ended_at})
                if previous.background is not None
                else None,
            ).merged_onto(previous)
            updated = dataclasses.replace(record, metadata=metadata)
            self._crud.replace_message(record.session_id, record.sequence, updated)
            settled.append(updated)
        return settled

    def settle_by_results(
        self, session_id: int, results: Mapping[str, BackgroundResultBody]
    ) -> list[SessionContextRecord]:
        """按队列里的结论结算它们的后台占位，返回实际改写的行（新 metadata）。

        没有活动 Run 时由 ``placeholder_settlement.settle_queued_results`` 调用：这时没有上下文工作副本，直接改库。
        只改仍 ``pending`` 的后台占位，已结算的不动，重复调用幂等；结论早于占位行写入就到时没有行可改，
        之后并入时再结算。
        """

        settled: list[SessionContextRecord] = []
        for record in self._crud.list_unsettled_placeholders(session_id):
            body = results.get(str(record.message.get("tool_call_id")))
            previous = cast(ToolMessageMetadata, record.metadata)
            if body is None or previous.background is None or previous.status != "pending":
                continue
            updated = dataclasses.replace(
                record, metadata=body.settled_placeholder(previous.background).merged_onto(previous)
            )
            self._crud.replace_message(record.session_id, record.sequence, updated)
            settled.append(updated)
        return settled

    def expire_awaiting_decisions(
        self, session_id: int, tool_call_ids: frozenset[str], cancel_reason: str
    ) -> list[SessionContextRecord]:
        """把 ``tool_call_ids`` 里仍在等用户决定的占位推到 ``cancelled``，返回实际改写的行。

        :meth:`settle_placeholders` 不认这类行（``pending`` 的 HITL 占位）：它跨 Session 结算
        「工作已经没了」的占位，重启时会把挂起 Run 的提问一并打掉。这里按调用点名作废，
        哪些调用该作废由调用方按工具声明决定。等待条件与决定入口同一条（``awaits_user``），已
        结算的行不动，重复调用幂等。只改 metadata：占位仍是这次调用在模型协议上的结果。
        """
        settled: list[SessionContextRecord] = []
        for record in self._crud.get(session_id, include_in_context=True):
            if (
                record.message["role"] != "tool"
                or record.message["tool_call_id"] not in tool_call_ids
                or not record.awaits_user
            ):
                continue
            metadata = ToolMessageMetadata(status="cancelled", cancel_reason=cancel_reason).merged_onto(
                cast(ToolMessageMetadata, record.metadata)
            )
            updated = dataclasses.replace(record, metadata=metadata)
            self._crud.replace_message(record.session_id, record.sequence, updated)
            settled.append(updated)
        return settled

    def latest_user_input(
        self, session_id: int, db: DbSession | None = None
    ) -> SessionContextRecord | None:
        """最新一条显示出来的输入是用户输入时返回它（撤回只允许撤它），否则返回 ``None``。

        按 metadata 判断，不解析正文：通知、决定、后台结果同样是 user 角色。最新一条输入不是用户亲手打的
        （Agent 消息、主人交代的工作，含途中到达的）时也返回 ``None``：越过它撤回更早的输入会把它一起撤回，
        前端同样只让最新一条用户消息可撤回。已被撤回移出（不进上下文）的行不算；不投影的输入（卡片操作
        交给模型的那条）界面上没有，也不算——前端只能在显示出来的最新一条上撤回，之后的隐藏回合随它一起撤回。
        """
        for record in reversed(self._crud.get(session_id, include_in_context=True, db=db)):
            if record.run_id is None or not record.project_to_transport:
                continue
            metadata = record.metadata
            if isinstance(metadata, UserMessageMetadata) and metadata.kind in PRESENTED_INPUT_KINDS:
                return record if metadata.from_user else None
        return None

    def awaiting_decision_calls(
        self, session_id: int, *, db: DbSession | None = None
    ) -> dict[str, tuple[str, str]]:
        """Session 里仍在等用户决定的调用：调用 id → 原调用的「工具名、参数 JSON」。

        等待与否的事实源是工具结果行：决定入队时占位仍为 ``pending``，同调用未处理的决定由入队处去重；
        ``prepare_input`` 确认队列消息、把占位结算为 ``completed``、写入决定消息在同一事务内完成。
        决定作为新消息交给模型，不重放原工具；并入时已不在等待的决定只确认、不写入。等待判定只在
        ``SessionContextRecord.awaits_user``（与侧栏「等你操作」同一条）。工具名与参数取自发起
        这次调用的 assistant 消息，不依赖工具自己的业务事实；参数供决定入口校验
        带载荷的决定（所选项是否属于这次调用）。
        """
        records = [
            r
            for r in self._crud.get(session_id, include_in_context=True, db=db)
            if r.run_id is not None
        ]
        awaiting = {
            record.message["tool_call_id"]
            for record in records
            if record.message["role"] == "tool" and record.awaits_user
        }
        return {
            call["id"]: (call["function"]["name"], call["function"]["arguments"])
            for record in records
            if record.message["role"] == "assistant"
            for call in record.message.get("tool_calls") or ()
            if call["id"] in awaiting
        }

    def close_unclosed_tool_calls_for_run(
        self, session_id: int, run_id: int, db: DbSession | None = None
    ) -> list[str]:
        """按完整配对计划为指定 Run 的缺失结果补中断占位，不重放工具。

        外部事务由恢复用例拥有。ContextProtocolError 表示原始调用依据不完整，此时不写任何
        占位；恢复用例保留原始记录并单独完成 Run 取消，避免一个坏 Session 阻断整个后端启动。
        结果只重排模型输入，不改持久序号；返回本次补建的调用 ID。
        """

        records = [
            r
            for r in self._crud.get(session_id, include_in_context=True, db=db)
            if r.run_id is not None
        ]
        entries = [
            ContextEntry(
                run_id=record.run_id,
                message=record.message,
                sequence=record.sequence,
                message_id=record.message_id,
                metadata=record.metadata,
                turn=record.turn,
            )
            for record in records
            if record.run_id == run_id
        ]
        plans = plan_tool_call_closures(entries)
        next_sequence = self._store.max_sequence(session_id, db=db) + 1
        repaired: list[str] = []
        for plan in plans:
            for slot in plan.missing_slots:
                # 占位属于发起调用的那一回合。
                self._store.append(
                    session_id,
                    run_id,
                    build_placeholder_tool_message(slot.call_id, slot.tool_name),
                    next_sequence,
                    True,
                    ToolMessageMetadata(status="cancelled"),
                    db=db,
                    turn=entries[plan.target_index].turn,
                )
                repaired.append(slot.call_id)
                next_sequence += 1
        return repaired
