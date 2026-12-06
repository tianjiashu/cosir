"""分叉的来源：按回合切分一个 Session 的上下文，把切点之前的内容复制成新 Session 的历史，不创建历史 Run。

三种分叉（手动分叉、带上下文的委派、提议开出的分叉）是同一种语义：复制一段已了结的历史，交给一个新会话。
只有两处不同——新会话归谁、向谁交差（身份声明的第一段），与切在哪里：手动分叉切在所选回复这一回合的结尾
（按回合号找，回合规则只在 ``RuntimeMessageContextManager._opens_turn``）；由工具调用发起的复制切在发起调用的
那条 assistant 消息之后，那条消息就是分叉这个动作本身，它里面的调用在分支里没有结果，这是边界不是例外。

入口规则三种共用（:meth:`ForkSource.require_settled`）：切点之前交出去的工作（后台命令、派生的子会话）必须都已
了结，分支因此不会继承「还在跑」的东西，卡片、看板与产出可以原样带过去。副本原样保留回合号与展示，不从
``run_id`` / ``project_to_transport`` 推导边界——复制会改写 ``run_id``。副本没有本地 Run。
"""

from __future__ import annotations

from copy import deepcopy
from dataclasses import dataclass, replace
from typing import cast

from openai.types.chat import ChatCompletionMessageFunctionToolCallParam
from sqlalchemy.orm import Session as DbSession

from app.common.path.system_cosir import session_scratch_dir
from app.core.context.context_entry import ContextEntry
from app.core.context.context_store import ContextStore
from app.core.context.tool_call_closure import plan_tool_call_closures
from app.core.workflow.message_queue.message_bodies.notice import NoticeBody
from app.models.message_context.message_metadata.tool_message_metadata import ToolMessageMetadata
from app.models.message_context.message_metadata.user_message_metadata import UserMessageMetadata
from app.models.message_context.session_context import SessionContextRecord, turn_withdrawn
from app.models.run.run_record import RunRecord
from app.models.run.run_status import ACTIVE_RUN_STATUSES
from app.models.session.session_extra import SessionFork, SessionForkLaunch
from app.models.session.session_fork_errors import SessionForkConflictError
from app.models.session.session_kind import SessionType
from app.models.session.session_record import SessionRecord
from app.service.session.started_session_identity import STARTED_DUTIES, STARTED_INTRO
from app.storage.crud.session_context_crud import SessionContextCrud

_NOT_INHERITED_CONTENT = (
    "The result of this tool call was not inherited in this branch. No tool output is available."
)
_NOT_INHERITED_REASON = "此分叉未继承调用结果"

# 分支的身份声明（``ForkSource.identity_notice``），三种分叉同一个组装：你是谁、归谁、向谁交差（唯一按类型不同的
# 一段）→ 继承了什么 → 什么不归你 → 临时目录与可写根。继承的历史是第一人称的，副本自己分不清哪些事归它——曾把
# 来源没做完的请求接过去，并自认是来源会话；系统提示词也是来源的（接缓存），按会话不同的事实只能在这里更正。
_MANUAL_OWNER = (
    "You are session {target_id}, a copy the user made of session {source_id}. You work for the user "
    "here, and nothing you do is reported automatically."
)
# 复制来的系统提示词是来源的（面向用户），这里更正：没有人在这里和它对话，需要用户的工具会被准入拒绝。
_DELEGATED_OWNER = (
    "You are session {target_id}, a background child that session {source_id} delegated part of its "
    "work to. Your only job is the assignment in the next message. Each time you finish working on it, "
    "your final reply is reported to session {source_id} automatically, so do not send it with "
    "session_send. Nobody talks with you here, whatever the instructions above say: the user can open "
    "this conversation to read it but cannot reply, and tools that need the user (asking questions, "
    "presenting deliverables, suggesting next steps, proposing conversations, filling a terminal) are "
    "refused, so put everything into your final reply."
)
# 用户点提议卡开出的分叉：会话归用户，提议方只收汇报；职责与全新开出的同一份（``started_session_identity``）。
_STARTED_OWNER = f"{STARTED_INTRO} {STARTED_DUTIES}"
_HISTORY_TO_REPLY = (
    " The conversation above was copied from session {source_id}, up to the reply the user chose."
)
# 由调用发起的复制到发起调用为止：那条消息里的调用（含发起调用自己）在分支里都没有结果，同批已执行的也一样。
_HISTORY_TO_CALL = (
    " The conversation above was copied from session {source_id} as background, up to and including "
    "its last message: the tool call that created you. No call in that message has a result here, "
    "and you cannot tell whether the others in it already ran. Requests in the copied conversation "
    "belong to that session, even where they read as your own work, so do not pick them up."
)
# 复制来的历史里可能有一条更早的交接通知（「你是会话 B，结果汇报给 A」），换了 Session 就不成立，而上下文只追加、
# 不改写历史行。写成「如果有，就不再适用」，复制到没复制到都成立，再分叉一次也成立。
_EARLIER_IDENTITY = (
    " Any earlier notice above that names a different session as you or says where your replies are "
    "reported no longer applies."
)
# 结论没带过来的调用：历史行原样复制、不改写（接缓存），由这句话说明。
_CALLS_WITHOUT_OUTCOME = (
    " These tool calls in the copied conversation have no outcome here: {calls}. Their outcomes stayed "
    "in session {source_id} and will never arrive here. Do not wait for them, and redo the work "
    "yourself if you need it."
)
# 复制范围里委派出去、最终汇报不在复制范围里的子会话：它们属于来源，汇报回到来源。
_CHILDREN_OF_SOURCE = (
    " These sessions were delegated in the copied conversation and belong to session {source_id}: "
    "{sessions}. Their reports go there, not here; read them with session_read if you need their "
    "results, and do not stop or direct them."
)
# 工作区与来源共用：历史里写过的文件此后可能已被改动（读后变更通知只覆盖读过的文件）。
_SHARED_WORKSPACE = (
    " This workspace is shared with session {source_id}: files may have changed since the copied "
    "conversation, so read a file's current content before relying on what the conversation says "
    "about it."
)
# 临时目录按会话 id 推导，分叉沿用来源的系统提示词，里面写的是来源的目录（文件工具写不进去）。
_SCRATCH_DIR = (
    " Your scratch directory is {scratch_dir}; it replaces any scratch directory stated earlier."
)
# 分叉沿用来源的系统提示词（接缓存），可写根只能在这里告知；来源自己也收窄过时以这一条为准。
_WRITABLE_ROOT = (
    " Your writable root is {writable_root} (relative to the workspace root): file-writing tools "
    "are refused outside it and commands start there by default. This replaces any writable "
    "area stated earlier. Do not change files outside it by other means; report what needs to "
    "change there instead."
)


@dataclass(frozen=True)
class ForkCut:
    """分叉的切点：复制序号小于 ``before_sequence`` 的行，分支以 ``launch`` 作为初始配置；``at_call`` 为真时
    切在发起调用的那条消息之后（由工具调用发起的复制）。"""

    before_sequence: int
    launch: SessionForkLaunch
    at_call: bool = False


@dataclass(frozen=True)
class ForkSource:
    """一个来源 Session 在分叉写事务里读到的全部行、Run 与派生出的子会话；切点、入口判定、初始配置与复制都按它算。

    ``rows`` 是全部 context 行（含不进上下文、不投影的）：切点与复制都要看到撤回移出与隐藏的行。
    ``answered_in_queue`` 是来源外部队列里还没并入的消息送达了结局的调用（``answered_calls``）：结局
    还在队列里的调用同样不在复制范围内。``derived`` 是来源直接派生的子会话，``open_derived`` 是其中此刻还没
    了结的（口径只在 ``OutstandingWork``，由调用方读好传入：这里是不读库的值对象）。
    """

    session: SessionRecord
    rows: list[SessionContextRecord]
    runs: list[RunRecord]
    answered_in_queue: frozenset[str] = frozenset()
    derived: tuple[SessionRecord, ...] = ()
    open_derived: frozenset[int] = frozenset()

    def cut_after_turn(self, turn: int) -> ForkCut:
        """手动分叉：切在所选回复这一回合的结尾，配置取这一回合所在的 Run。

        异常:
            KeyError: 回合不在这个 Session 的对话里或已被撤回，映射 404。
            SessionForkConflictError: 这是最后一个回合且 Session 还有活动 Run（``FORK_TURN_UNSETTLED``）。
        """
        start = self.turn_start(turn)
        before_sequence = next(
            (row.sequence for row in self._conversation() if row.turn > start.turn), None
        )
        if before_sequence is None:
            if any(run.status in ACTIVE_RUN_STATUSES for run in self.runs):
                raise SessionForkConflictError(
                    "FORK_TURN_UNSETTLED", "this reply is still running", retryable=False
                )
            before_sequence = self.rows[-1].sequence + 1
        return ForkCut(before_sequence, self._launch_of(start.run_id))

    def cut_before_call(self, run_id: int, call_id: str) -> ForkCut:
        """由工具调用发起的复制：切在发起调用的那条 assistant 消息之后，当前回合到这次调用为止都进分支。

        只看这条消息的位置：带上下文的委派在调用执行时复制，此时它是本 Run 最新的保留行；提议在用户点开始
        时才复制，它之后的行（这次调用的结果、后来的回合）都不进分支。这条消息里的
        调用都还没有结果行，由 :meth:`copy_before` 的闭合补上同一段「未继承」结果：同一批里的几次派生因此
        前缀逐字节相同，能共用提示词缓存；「是哪次调用建了你」写在身份通知里，不改写复制的行。

        异常:
            KeyError: 这个 Run 没有发起过这次调用。
        """
        conversation = self._conversation()
        call_row = next(
            (
                r
                for r in reversed(conversation)
                if r.run_id == run_id
                and r.include_in_context
                and r.message["role"] == "assistant"
                and any(
                    c["id"] == call_id
                    for c in cast(
                        list[ChatCompletionMessageFunctionToolCallParam],
                        r.message.get("tool_calls", []),
                    )
                )
            ),
            None,
        )
        if call_row is None:
            raise KeyError(call_id)
        return ForkCut(call_row.sequence + 1, self._launch_of(run_id), at_call=True)

    def require_settled(self, cut: ForkCut) -> None:
        """入口规则：结果行在切点之前、且它交出去的工作还没了结的调用，挡住这次分叉。

        交出去的工作两类：后台命令（占位行带 ``background`` 且仍是 ``pending``：运行中与收尾中都算），与委派出的
        子会话（``open_derived``）。看「结果行在切点之前」而不是「调用在切点之前」：由调用发起的复制切在发起调用
        那条消息之后，那条消息里同批的调用还没有结果行，它们是分叉这个动作本身，不能把自己挡住。等用户回答的
        提问不挡：它在等你、不是在跑，按 :meth:`_awaiting_calls` 结算成未继承。

        异常:
            SessionForkConflictError: ``FORK_TURN_UNSETTLED``，消息写明是哪些工作没结束（工具把它原样交给模型）。
        """
        open_children = {
            child.extra.deriving_call_id: child.title
            for child in self.derived
            if child.id in self.open_derived
        }
        running: list[str] = []
        for row in self._results_before(cut.before_sequence):
            metadata = cast(ToolMessageMetadata, row.metadata)
            call_id = row.message["tool_call_id"]
            if metadata.background is not None and metadata.status == "pending":
                running.append(metadata.background.label)
            elif call_id in open_children:
                running.append(open_children[call_id] or "sub-agent")
        if running:
            raise SessionForkConflictError(
                "FORK_TURN_UNSETTLED",
                "work handed out before this point is still running: "
                + ", ".join(running)
                + ". Wait for it to finish (wait_messages) before copying this conversation",
                retryable=False,
            )

    def turn_start(self, turn: int) -> SessionContextRecord:
        """返回回合 ``turn`` 的首行。

        回合已被撤回时同样拒绝：撤回会留下「更早调用在这一回合才并入的结果」，它们仍带这个回合号、
        仍是保留行，只看保留行就会切在一个已撤回的回合上。

        异常:
            KeyError: 回合不在这个 Session 的对话里或已被撤回。
        """
        turn_rows = [r for r in self.rows if r.turn == turn and r.sequence > 0]
        if not turn_rows or turn_withdrawn(turn_rows):
            raise KeyError(turn)
        return min(turn_rows, key=lambda r: r.sequence)

    def copy_before(
        self,
        cut: ForkCut,
        target: SessionRecord,
        crud: SessionContextCrud,
        db: DbSession,
    ) -> int:
        """把切点之前的保留行复制给 ``target``，切点两侧被切开的调用在这里收尾；返回复制的行数。

        缺结果的调用补一条未继承结果（照常投影：卡片落到「已取消 · 未继承」，不留一个永远未结束的调用），配对先按
        原 Run 身份做，后面同 id 的结果才不会顶替前一个 Run 缺失的那条；孤立或重复的结果中止调用方的事务。继承行
        收不到执行更新，``run_id`` 为空已表达这一点。不复制来源 Run 的状态、用量与耗时。已有行的正文一律原样复制：
        分支发给模型的内容以来源已发出的内容为前缀，只在末尾追加（补上的未继承结果、身份声明）。展示照来源：三种
        分叉都看得到继承的历史（前端在切点处默认收起）。
        """
        before_sequence = cut.before_sequence
        prefix = [r for r in self.rows if r.retained and r.sequence < before_sequence]
        system = next((r for r in prefix if r.sequence == 0), None)
        if system is None:
            raise RuntimeError(f"session {self.session.id} has no persisted system prompt")
        ContextStore.to_system_prompt_entry(self.session.id, system)  # 只做校验：系统提示词须合法
        entries = [
            ContextEntry(r.message, r.run_id, r.sequence, r.message_id, r.metadata, turn=r.turn)
            for r in prefix
            if r.include_in_context
        ]
        repairs: dict[int, list[SessionContextRecord]] = {}
        for plan in plan_tool_call_closures(entries):
            owner = entries[plan.target_index]
            repairs[owner.sequence] = [
                SessionContextRecord(
                    session_id=target.id,
                    run_id=None,
                    sequence=0,
                    turn=owner.turn,
                    include_in_context=True,
                    message={
                        "role": "tool",
                        "tool_call_id": slot.call_id,
                        "content": _NOT_INHERITED_CONTENT,
                    },
                    metadata=ToolMessageMetadata(status="cancelled", cancel_reason=_NOT_INHERITED_REASON),
                )
                for slot in plan.missing_slots
            ]
        awaiting = self._awaiting_calls(before_sequence)
        result: list[SessionContextRecord] = []
        for row in prefix:
            metadata = deepcopy(row.metadata)
            if row.message["role"] == "tool" and row.message["tool_call_id"] in awaiting:
                # 分叉时仍在等的占位（等用户回答，或发起调用同批里的）：结论不会来了，卡片落到「已取消 · 未继承」，
                # 展示数据与后台记录照留。
                metadata = cast(ToolMessageMetadata, metadata).model_copy(
                    update={"status": "cancelled", "cancel_reason": _NOT_INHERITED_REASON}
                )
            result.append(
                replace(
                    row,
                    id=None,
                    session_id=target.id,
                    run_id=None,
                    # 正文原样复制，结论没继承过来的占位也不改写：这些行在来源里已经发给过模型，分支的请求
                    # 必须以来源的请求为前缀（接缓存；Claude 的思考块绑定在它之前的全部内容上，改了即失效）。
                    # 「结论不会来了」改由身份声明告诉模型（``identity_notice``），卡片状态由 metadata 表达。
                    message=deepcopy(row.message),
                    metadata=metadata,
                )
            )
            result.extend(repairs.get(row.sequence, []))
        for sequence, row in enumerate(result):
            crud.create(replace(row, sequence=sequence), db=db)
        return len(result)

    def _conversation(self) -> list[SessionContextRecord]:
        """切分只看保留下来的对话行：系统提示词不属于回合，撤回移出的行不算。"""
        return [r for r in self.rows if r.retained and r.sequence > 0]

    def _results_before(self, before_sequence: int) -> list[SessionContextRecord]:
        """切点之前保留下来的工具结果行。"""
        return [
            r
            for r in self._conversation()
            if r.sequence < before_sequence
            and r.message["role"] == "tool"
            and isinstance(r.metadata, ToolMessageMetadata)
        ]

    def _launch_of(self, run_id: int | None) -> SessionForkLaunch:
        """本地回合取它所在 Run 的发起配置，继承来的回合取来源自己的初始配置。"""
        if run_id is None:
            return cast(SessionFork, self.session.extra.fork).initial_launch.model_copy(deep=True)
        return SessionForkLaunch.from_run(next(r for r in self.runs if r.id == run_id))

    def _awaiting_calls(self, before_sequence: int) -> frozenset[str]:
        """切点之前分叉时仍在等的占位：等用户回答的提问，或（只会出现在由调用发起的复制里）还没落定的占位。

        入口规则已经挡掉还在跑的后台工作，手动分叉这里只剩提问。原样继承的话，分支里的卡片永远「等你操作」。
        """
        return frozenset(
            r.message["tool_call_id"]
            for r in self._results_before(before_sequence)
            if cast(ToolMessageMetadata, r.metadata).status in {"pending", "running"}
        )

    def _outcomes_outside_cut(self, before_sequence: int) -> frozenset[str]:
        """结论不在复制范围内的调用：仍在等的占位，以及结局（后台结论、决定、原地结算时的作废 / 重启通知，见
        ``NoticeBody.tool_call_ids``）写在切点之后的行里、或还在来源队列里没并入的。

        后者的卡片照来源原样（来源已把占位结算成终态，展示是真的），只是模型没读到结论，由身份声明点名。
        """
        answered_outside = set(self.answered_in_queue) | {
            call
            for r in self.rows
            if r.sequence >= before_sequence and isinstance(r.metadata, UserMessageMetadata)
            for call in r.metadata.answered_calls
        }
        answered_inside = {
            r.message["tool_call_id"] for r in self._results_before(before_sequence)
        }
        return frozenset(
            (answered_outside & answered_inside) | self._awaiting_calls(before_sequence)
        )

    def _call_names(self, before_sequence: int, calls: frozenset[str]) -> list[str]:
        """复制范围内这些调用，按结果行出现的顺序写成 ``工具名 (调用 id)``。"""
        prefix = [r for r in self.rows if r.retained and r.sequence < before_sequence]
        names = {
            call["id"]: call["function"]["name"]
            for r in prefix
            if r.message["role"] == "assistant"
            for call in cast(
                list[ChatCompletionMessageFunctionToolCallParam], r.message.get("tool_calls", [])
            )
        }
        return [
            f"{names.get(r.message['tool_call_id'], 'tool call')} ({r.message['tool_call_id']})"
            for r in self._results_before(before_sequence)
            if r.message["tool_call_id"] in calls
        ]

    def _children_reporting_elsewhere(self, before_sequence: int) -> list[str]:
        """复制范围里委派出去、最终汇报不在复制范围里的子会话，写成 ``标题 (session id)``。

        委派调用当场完成，子会话的结论是它之后以 Agent 消息交来的汇报（按 Session 关联、不绑定调用），所以按汇报的
        来源会话认；中间结果不算交差。
        """
        delegated = {r.message["tool_call_id"] for r in self._results_before(before_sequence)}
        sources = [
            r.metadata.source
            for r in self._conversation()
            if r.sequence < before_sequence
            and isinstance(r.metadata, UserMessageMetadata)
            and r.metadata.source is not None
        ]
        reported = {
            source.session_id
            for source in sources
            if source is not None and source.report is not None and source.report.ending != "interim"
        }
        return [
            f"{child.title or 'sub-agent'} (session {child.id})"
            for child in self.derived
            if child.extra.deriving_call_id in delegated and child.id not in reported
        ]

    def identity_notice(self, target: SessionRecord, cut: ForkCut) -> NoticeBody:
        """分支的身份声明，由调用方在建分支的同一写事务里入队；三种分叉同一个组装。

        「分支是谁、和来源什么关系」是分叉自己的事实（会话类型、派生调用、可写根都在建分支时定下），所以
        声明归这里，不归发起分叉的工具；与分支同一事务写入，分支存在就一定带着它，不会留下不知道自己是谁的
        分支。分叉原样沿用来源的系统提示词，所以凡是按会话不同的事实（会话 id、临时目录、可写根）都只能在
        这里更正；历史行不改写，模型只能从这条声明知道哪些结论不会来、哪些子会话不归它。
        """
        if target.session_type == SessionType.DELEGATED:
            owner = _DELEGATED_OWNER
        elif target.extra.started_by is not None:
            owner = _STARTED_OWNER
        else:
            owner = _MANUAL_OWNER
        # 每段单独 format：标题、调用 id、路径作为值插入，不会被当成模板再解析。
        ids = {"target_id": target.id, "source_id": self.session.id}
        parts = [
            owner.format(**ids),
            (_HISTORY_TO_CALL if cut.at_call else _HISTORY_TO_REPLY).format(**ids),
            _EARLIER_IDENTITY,
        ]
        calls = self._call_names(cut.before_sequence, self._outcomes_outside_cut(cut.before_sequence))
        if calls:
            parts.append(_CALLS_WITHOUT_OUTCOME.format(calls=", ".join(calls), **ids))
        children = self._children_reporting_elsewhere(cut.before_sequence)
        if children:
            parts.append(_CHILDREN_OF_SOURCE.format(sessions=", ".join(children), **ids))
        parts.append(_SHARED_WORKSPACE.format(**ids))
        parts.append(_SCRATCH_DIR.format(scratch_dir=session_scratch_dir(target.id)))
        if target.extra.writable_root is not None:
            parts.append(_WRITABLE_ROOT.format(writable_root=target.extra.writable_root))
        return NoticeBody(content="".join(parts), notice_kind="fork_handover")
