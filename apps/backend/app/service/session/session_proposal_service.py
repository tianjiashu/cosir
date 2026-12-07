"""``start_session`` 提议的生命周期：开出（用户点开始，或用户在对话里要求）、不要了、在这里做。

提议的唯一来源是提议调用结果行上的 ``ToolResultFacts.session_proposal``；用户的结局（不要了、在这里做）是同一行
metadata 的 ``proposal_outcome``，事后由本服务写入、经工具状态事件投影到这张卡；「已开始」不存在这里，它的事实是
被开出一方的 ``SessionExtra.started_by``（快照顶层 ``started_sessions``）。三种去向互斥：每个命令在一个写事务里
先查后写（开始查结局与已开出，不要了 / 在这里做查已开出与结局），由 SQLite 写锁排定先后，不另加锁。

不负责：复制上下文（``SessionService.copy_into``）、用户消息的组装与投递时机（「在这里做」的入队由
``AssistantTransportService.do_proposal_here`` 在同一事务里完成，本服务只认领结局）。
"""

import dataclasses
from collections.abc import Callable
from typing import cast

from sqlalchemy.orm.session import Session as DbSession

from app.common.config.logging.logger import log
from app.core.tool.multi_agent.outgoing_message import prepare_assignment
from app.core.tool.multi_agent.session_tool_scope import main_agent_tool_surface
from app.core.tool.placeholder_settlement import publish_settled
from app.core.workflow.message_queue.session_message import NoticeBody, RunLaunch, SessionMessage
from app.models.message_context.conversation_input import InputOrigin
from app.models.message_context.message_metadata.tool_message_metadata import (
    ToolMessageMetadata,
    ToolResultFacts,
)
from app.models.message_context.session_context import SessionContextRecord
from app.models.session.session_command_errors import SessionCommandConflictError
from app.models.session.session_extra import SessionExtra, SessionStart
from app.models.session.session_fork_errors import SessionForkConflictError
from app.models.session.session_kind import SessionType
from app.models.session.session_proposal import SessionProposal, SessionProposalOutcome
from app.models.session.session_record import SessionRecord
from app.service import depends as service_depends
from app.service.session.started_session_identity import started_fresh_identity
from app.session_runtime.session_runtime_space_registry import session_runtime_spaces
from app.session_runtime.workspace_operation_registry import workspace_operations
from app.storage.store_engines import main_db_factory
from app.storage.write_transaction import begin_immediate


class SessionProposalService:
    """提议的开出与结局；无状态，事实都在提议行与被开出的会话上。"""

    def __init__(self) -> None:
        self._sessions = service_depends.get_session_service()
        self._session_crud = service_depends.get_session_crud()
        self._context_crud = service_depends.get_session_context_crud()
        self._runs = service_depends.get_run_crud()
        self._state = service_depends.get_conversation_state_service()
        self._db_factory = main_db_factory()

    # ── 开出 ──────────────────────────────────────────────────────────────

    def start_proposed(self, session_id: int, tool_call_id: str) -> SessionRecord:
        """用户点了提议卡（``own_initiative``）：按提议开出侧栏会话；重复点击返回同一个会话。

        只有本会话自己 Run 里、仍保留且没有结局的提议能开：继承来的行没有本地 Run，也就没有可沿用的配置。

        异常:
            KeyError: Session 不存在。
            SessionCommandConflictError: ``PROPOSAL_UNAVAILABLE``（没有这次提议、所在回合已撤回，或用户已选了
                不要 / 在这里做）。
            SessionForkConflictError: ``WORKSPACE_BUSY``；复制来源不可用。
        """
        return self._start_for_user(
            session_id, tool_call_id, lambda proposer, db: self._open_proposal(proposer.id, tool_call_id, db)
        )

    def start_requested(
        self, session_id: int, *, run_id: int, tool_call_id: str, proposal: SessionProposal
    ) -> SessionRecord:
        """用户在对话里要求另开会话（``user_asked``）：在这次调用里当场开出，不出「开始」。

        调用还在执行、结果行还没写，提议由调用方直接交来；带上下文时切点与点卡片一样在这次调用处
        （``ForkSource.cut_before_call``：发起调用的那条消息此时已保留）。

        异常:
            KeyError: Session 不存在。
            SessionForkConflictError: ``WORKSPACE_BUSY``；复制来源不可用。
        """
        return self._start_for_user(session_id, tool_call_id, lambda _proposer, _db: (run_id, proposal))

    def _start_for_user(
        self,
        session_id: int,
        tool_call_id: str,
        locate: Callable[[SessionRecord, DbSession], tuple[int, SessionProposal]],
    ) -> SessionRecord:
        """按一份提议开出归用户的侧栏会话；两种发起方式只在「提议从哪来」（``locate``：所在 Run 与提议）上不同。

        ``fork`` 复制到提议调用为止，``fresh`` 建一个带主 Agent 工具面的新会话并写身份声明。会话归用户（不是
        派生），只经 ``started_by`` 汇报给提议方。判重、建会话、身份声明与任务说明在工作区闸门内同一个写事务里
        完成；同一次调用已开出过就返回那一个。任务说明经 ``prepare_assignment`` 投递为带提议方来源
        （``InputOrigin.relation="started"``）的用户输入，配置取提议所在的 Run：它是新会话要执行的任务，
        不可改成普通 Agent 来信，也不可冒充用户亲手输入。提交后拉起 actor、推送目录失效，并刷新提议方
        快照里的 ``started_sessions``。
        """
        proposer = self._session_crud.get(session_id)
        started: SessionProposal | None = None
        try:
            with (
                workspace_operations.operation(proposer.workspace_id, timeout=10),
                begin_immediate(self._db_factory) as db,
            ):
                target = self._started_from(session_id, tool_call_id, db)
                if target is None:
                    run_id, started = locate(proposer, db)
                    target = self._open_for_user(proposer, run_id, tool_call_id, started, db)
        except TimeoutError as exc:
            raise SessionForkConflictError(
                "WORKSPACE_BUSY", "workspace has an active structural operation"
            ) from exc
        if started is not None:
            session_runtime_spaces.get_or_create(target.id)  # 拉起 actor，它读到队列里的任务说明开出 Run
            log.info(
                "user_session_started",
                extra={
                    "msg": "按提议开出归用户的会话",
                    "data": {
                        "session_id": session_id,
                        "tool_call_id": tool_call_id,
                        "initiation": started.initiation,
                        "started_session_id": target.id,
                    },
                },
            )
            service_depends.get_session_feed().publish_catalog(target.workspace_id, target.session_type)
            self._state.refresh_started_sessions(session_id)
        return target

    def _open_for_user(
        self,
        proposer: SessionRecord,
        run_id: int,
        tool_call_id: str,
        proposal: SessionProposal,
        db: DbSession,
    ) -> SessionRecord:
        """在调用方事务里按提议建会话、写身份声明、投递任务说明。"""
        started_by = SessionExtra(
            started_by=SessionStart(
                session_id=proposer.id, tool_call_id=tool_call_id, source_title=proposer.title
            )
        )
        queue = service_depends.get_session_message_queue()
        if proposal.context == "fork":
            target = self._sessions.copy_into(
                db,
                proposer.id,
                lambda source: source.cut_before_call(run_id, tool_call_id),
                title=proposal.title,
                session_type=SessionType.USER_FORK,
                depth=0,
                extra=started_by,
            )
        else:
            target = self._sessions.create_session(
                proposer.workspace_id,
                proposal.title,
                db=db,
                # 全新开出的也挂在提议方下面（带上下文的由 ``copy_into`` 挂到来源，也就是提议方）。
                extra=started_by.model_copy(update={"sidebar_parent_session_id": proposer.id}),
                tool_surface=main_agent_tool_surface(),
            )
            queue.put(
                target.id,
                SessionMessage.of(
                    NoticeBody(
                        content=started_fresh_identity(target.id, proposer.id),
                        notice_kind="fork_handover",
                    )
                ),
                db=db,
            )
        # 任务说明与会话同一事务写入；actor 要读到已提交的会话才能拉起，由调用方在提交后拉起。
        queue.put(
            target.id,
            prepare_assignment(
                proposal.brief(proposer.id),
                origin=InputOrigin(session_id=proposer.id, name=proposer.title, relation="started"),
                launch=cast(RunLaunch, RunLaunch.from_run(self._runs.get_in_db(db, run_id))),
            ),
            db=db,
        )
        return target

    # ── 结局 ──────────────────────────────────────────────────────────────

    def dismiss(self, session_id: int, tool_call_id: str) -> None:
        """用户不要这次提议（卡片上的 ✕）：记下结局，之后不能再开；重复不要是同一个结果。

        异常:
            KeyError: Session 不存在。
            SessionCommandConflictError: ``PROPOSAL_UNAVAILABLE``（没有这次提议、所在回合已撤回、已开出，或已选了
                在这里做）。
        """
        self._session_crud.get(session_id)
        with begin_immediate(self._db_factory) as db:
            row = self._proposal_row(session_id, tool_call_id, db)
            if cast(ToolMessageMetadata, row.metadata).proposal_outcome == "dismissed":
                return
            record = self._settle(row, "dismissed", db)
        self.publish_outcome(record)

    def claim_for_here(
        self, session_id: int, tool_call_id: str, db: DbSession
    ) -> tuple[SessionProposal, SessionContextRecord]:
        """「在这里做」：在调用方的写事务里记下结局并交回提议与更新后的行（调用方据提议在同一事务里投递用户消息，
        提交后 :meth:`publish_outcome`）。只认待开始的提议，重复认领按冲突拒绝：重复会多发一条消息。

        异常:
            SessionCommandConflictError: ``PROPOSAL_UNAVAILABLE``（没有这次提议、所在回合已撤回、已开出或已有结局）。
        """
        record = self._settle(self._proposal_row(session_id, tool_call_id, db), "done_here", db)
        return self._proposal_of(record), record

    def _settle(
        self, row: SessionContextRecord, outcome: SessionProposalOutcome, db: DbSession
    ) -> SessionContextRecord:
        """在调用方事务里把还没去向的提议行的结局写成 ``outcome``；已开出或已有结局即冲突。"""
        session_id = row.session_id
        tool_call_id = str(row.message.get("tool_call_id"))
        metadata = cast(ToolMessageMetadata, row.metadata)
        if metadata.proposal_outcome is not None or self._started_from(session_id, tool_call_id, db) is not None:
            raise self._unavailable("这个提议已经处理过了")
        updated = dataclasses.replace(row, metadata=metadata.model_copy(update={"proposal_outcome": outcome}))
        self._context_crud.replace_message(session_id, row.sequence, updated, db=db)
        log.info(
            "session_proposal_resolved",
            extra={
                "msg": "提议有了用户结局",
                "data": {"session_id": session_id, "tool_call_id": tool_call_id, "outcome": outcome},
            },
        )
        return updated

    @staticmethod
    def publish_outcome(record: SessionContextRecord) -> None:
        """提交后把结局投影到已物化的快照（与 Run 外结算的占位同一条路，见 ``publish_settled``）。"""
        publish_settled([record])

    # ── 读取 ──────────────────────────────────────────────────────────────

    def open_proposal_titles(self, session_id: int) -> list[str]:
        """本会话还待用户处理的提议（Agent 自己提的、仍保留、没有结局、没开出），按提议顺序取标题。

        给 ``start_session`` 的工具反馈用：让模型知道还挂着哪些，不把同一件事再提一次。
        """
        started = {
            cast(SessionStart, session.extra.started_by).tool_call_id
            for session in self._session_crud.list_started_by(session_id)
        }
        titles: list[str] = []
        for row in self._context_crud.get(session_id):
            metadata = row.metadata
            if not (
                row.retained
                and row.run_id is not None
                and row.message["role"] == "tool"
                and isinstance(metadata, ToolMessageMetadata)
                and metadata.facts is not None
                and metadata.facts.session_proposal is not None
            ):
                continue
            proposal = metadata.facts.session_proposal
            if (
                proposal.initiation == "own_initiative"
                and metadata.proposal_outcome is None
                and str(row.message["tool_call_id"]) not in started
            ):
                titles.append(proposal.title)
        return titles

    def _started_from(self, session_id: int, tool_call_id: str, db: DbSession) -> SessionRecord | None:
        return next(
            (
                session
                for session in self._session_crud.list_started_by(session_id, db)
                if cast(SessionStart, session.extra.started_by).tool_call_id == tool_call_id
            ),
            None,
        )

    def _open_proposal(self, session_id: int, tool_call_id: str, db: DbSession) -> tuple[int, SessionProposal]:
        """还能开的提议（所在 Run 与提议本身）：没有用户结局。"""
        row = self._proposal_row(session_id, tool_call_id, db)
        if cast(ToolMessageMetadata, row.metadata).proposal_outcome is not None:
            raise self._unavailable("这个提议已经处理过了")
        return cast(int, row.run_id), self._proposal_of(row)

    def _proposal_row(self, session_id: int, tool_call_id: str, db: DbSession) -> SessionContextRecord:
        """提议所在的结果行，读自仍保留、属于本会话自己 Run 的行；读不到（撤回、继承来的）即不可用。"""
        row = next(
            (
                r
                for r in self._context_crud.get(session_id, include_in_context=False, db=db)
                if r.retained
                and r.run_id is not None
                and r.message["role"] == "tool"
                and r.message["tool_call_id"] == tool_call_id
                and isinstance(r.metadata, ToolMessageMetadata)
                and r.metadata.facts is not None
                and r.metadata.facts.session_proposal is not None
            ),
            None,
        )
        if row is None:
            raise self._unavailable("这个提议已不可用")
        return row

    @staticmethod
    def _unavailable(message: str) -> SessionCommandConflictError:
        """提议不能再处理：是用户命令与提议当前去向的冲突（不是复制冲突），刷新也不会变，不可重试。"""
        return SessionCommandConflictError("PROPOSAL_UNAVAILABLE", message, retryable=False)

    @staticmethod
    def _proposal_of(row: SessionContextRecord) -> SessionProposal:
        facts = cast(ToolResultFacts, cast(ToolMessageMetadata, row.metadata).facts)
        return cast(SessionProposal, facts.session_proposal)
