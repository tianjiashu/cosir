"""Assistant Transport 的应用服务：用户命令编排、Session 长订阅与历史分页。

本层把 wire 请求翻译成入队与命令，自己不做调度：是否新建、唤醒 Run、何时交接都由 Session 的
:class:`~app.core.session_actor.SessionActor` 监听外部队列后判定。消息一律经
``session_runtime_spaces.enqueue`` 入队（先确保 Session 的 actor 已拉起）；恢复与取消直接调用 actor。

错误契约：只抛领域异常，HTTP 映射归 API 层——``KeyError``（Session 不存在，404）、
``SessionCommandConflictError``（状态冲突，409）、``UserInputRejectedError`` / ``ValueError``（输入或领域
校验失败）。每个命令先认 Session（``get_session``），「Session 不存在」不会被说成别的冲突。attach 是跟随 Session
的长订阅，不触发业务执行。
"""

from __future__ import annotations

import asyncio
from collections.abc import AsyncIterator, Callable
from typing import Literal, TypeVar, cast

from app.assistant_transport.request import (
    ApplyConfigurationRequest,
    DecisionRequest,
    FinishConfigurationRequest,
    ProposalHereRequest,
    SendMessageRequest,
)
from app.assistant_transport.state.snapshot_window import HistoryPage
from app.assistant_transport.stream.session_sse_stream import SessionSseStream
from app.config.logging.logger import log
from app.core.tool.terminal_approval.registry import terminal_approvals
from app.core.workflow.cancel.stop_cause import StopCause
from app.core.workflow.cancel.tool_call_cancellation_registry import tool_call_cancellation_registry
from app.core.workflow.message_queue.session_message import (
    Delivery,
    RunLaunch,
    SessionMessage,
    UserInputBody,
)
from app.models.configuration_proposal import ConfigurationProposalOutcome
from app.models.enums.reasoning_effort import ReasoningEffort
from app.models.errors.input_errors import UserInputRejectedError
from app.models.message_context.session_context import SessionContextRecord
from app.models.run.run_command import RunCommand
from app.models.session.session_command_errors import SessionCommandConflictError
from app.models.terminal_permissions import TerminalPermissionMode
from app.service import depends as service_depends
from app.service.configuration.proposal.configuration_proposal_service import SelectedItem
from app.service.configuration.proposal.kinds.item_kind import ProposalItemError
from app.session_runtime.session_runtime_space import SessionRuntimeSpace
from app.session_runtime.session_runtime_space_registry import session_runtime_spaces
from app.storage.store_engines import main_db_factory
from app.storage.write_transaction import begin_immediate
from app.tools.tool_handler.terminal.command_results import command_results

_Written = TypeVar("_Written")


class AssistantTransportService:
    """用户命令编排与订阅；订阅的连接生命周期与 SSE 编码在 ``SessionSseStream``。"""

    def __init__(self) -> None:
        self._sessions = service_depends.get_session_service()
        self._queue = service_depends.get_session_message_queue()
        self._inputs = service_depends.get_user_input_service()
        self._states = service_depends.get_conversation_state_service()
        self._stream = SessionSseStream(self._states)

    # ── 命令 ──────────────────────────────────────────────────────────────

    async def send(self, session_id: int, request: SendMessageRequest) -> None:
        """发送：默认立即处理——空闲开新 Run，运行中插话（下一次模型请求前并入，同批没开始的调用让位），
        挂起时唤醒；用户要求排队（``request.queue``）时有活动 Run 就以 ``next_run`` 排到它结束后，每个
        Run 一条依次处理，用户可在队列里立即发送或删除。判定规则在 ``SessionActor.user_input_delivery``，
        投递协议见 :meth:`_deliver_user_input`。

        Agent 身份沿用 Session 当前 Run：Session 不绑定 Agent，身份随发起配置走，子 Agent 的 Session
        不能因为用户在它的页面里发一条消息就退回 ``main_agent``。尚无 Run 时用 ``main_agent``。
        """
        body = await asyncio.to_thread(
            self._inputs.prepare,
            session_id,
            request.to_run_command(),
            request.modelConfigId,
            request.reasoningEffort,
            await asyncio.to_thread(self._input_agent, session_id),
        )
        await self._deliver_user_input(
            session_id,
            queue=request.queue,
            write=lambda delivery: session_runtime_spaces.enqueue(
                session_id, SessionMessage.of(body, delivery=delivery)
            ),
        )

    async def _deliver_user_input(
        self, session_id: int, *, queue: bool, write: Callable[[Delivery], _Written]
    ) -> _Written:
        """用户输入的投递协议，发送与「在这里做」共用：Session 闸门内判定并入时机、写入、立即处理的交给 actor。

        ``write`` 在工作线程里按判定出的 ``delivery`` 把这条输入写进外部队列（可连同同一事务里的其他事实），
        返回值原样交回。判定与写入必须在同一次闸门内：actor 不会在两者之间开出或落定 Run，判定才不过期；执行者
        自行结束不经闸门，此时排队的消息由刚结束的 Run 收尾时接续。
        """
        space = await asyncio.to_thread(session_runtime_spaces.get_or_create, session_id)
        async with space.async_operation():
            return await self._deliver_in_gate(space, queue=queue, write=write)

    @staticmethod
    async def _deliver_in_gate(
        space: SessionRuntimeSpace, *, queue: bool, write: Callable[[Delivery], _Written]
    ) -> _Written:
        """:meth:`_deliver_user_input` 的闸门内部分：调用方已持这个 Session 的闸门（闸门不可重入）。"""
        delivery = await space.actor.user_input_delivery(queue=queue)
        written = await asyncio.to_thread(write, delivery)
        if delivery == "immediate":
            await space.actor.accept_immediate_input()
        return written

    def _input_agent(self, session_id: int) -> str:
        """用户输入开新 Run 时的 Agent 身份：沿用当前 Run 的，尚无 Run 时取分叉继承的，都没有用 ``main_agent``。"""
        current = self._sessions.require_current_run(session_id)
        if current is not None and current.agent_id:
            return current.agent_id
        initial = (
            RunLaunch.from_fork(self._sessions.get_session(session_id)) if current is None else None
        )
        return initial.agent_id if initial else "main_agent"

    async def do_proposal_here(
        self, session_id: int, tool_call_id: str, request: ProposalHereRequest
    ) -> None:
        """「在这里做」一张提议卡：记下结局并在本会话发出一条「在这里做：「标题」」的用户消息，二者同一事务。

        不分两步（前端先发消息、再标记）：那是两个事实，中间失败会留下发了消息却还能开始、或标记了却没发出的卡。
        投递时机同普通发送（不排队）；模型据它上下文里的这次提议在本会话接着做。

        异常:
            SessionCommandConflictError: ``PROPOSAL_UNAVAILABLE``（提议已开出、已有结局、所在回合已撤回）。
            UserInputRejectedError: 发起配置不可用，同发送。
            KeyError: Session 不存在。
        """
        agent_id = await asyncio.to_thread(self._input_agent, session_id)
        record = await self._deliver_user_input(
            session_id,
            queue=False,
            write=lambda delivery: self._claim_here(
                session_id, tool_call_id, request, agent_id, delivery
            ),
        )
        service_depends.get_session_proposal_service().publish_outcome(record)

    def _claim_here(
        self,
        session_id: int,
        tool_call_id: str,
        request: ProposalHereRequest,
        agent_id: str,
        delivery: Delivery,
    ) -> SessionContextRecord:
        with begin_immediate(main_db_factory()) as db:
            proposal, record = service_depends.get_session_proposal_service().claim_for_here(
                session_id, tool_call_id, db
            )
            body = self._inputs.prepare(
                session_id,
                RunCommand(text=f"在这里做：「{proposal.title}」"),
                request.modelConfigId,
                request.reasoningEffort,
                agent_id,
            )
            session_runtime_spaces.enqueue(
                session_id, SessionMessage.of(body, delivery=delivery), db=db
            )
        return record

    async def dismiss_proposal(self, session_id: int, tool_call_id: str) -> None:
        """不要一张提议卡：只记下结局，不投递消息、不经 Session 闸门（规则在 ``SessionProposalService.dismiss``）。"""
        await asyncio.to_thread(
            service_depends.get_session_proposal_service().dismiss, session_id, tool_call_id
        )

    async def apply_configuration(
        self, session_id: int, tool_call_id: str, request: ApplyConfigurationRequest
    ) -> None:
        """应用一张配置提议卡（规则在 ``ConfigurationProposalService.apply``），再按结局收尾
        （见 :meth:`_settle_configuration`）。

        先确认这条应用消息开新 Run 用的配置可用：配置已写进本机却发不出消息，Agent 就不知道发生了什么。

        应用、写结局与发出应用消息在同一次 Session 闸门里：同一张卡的重复点击、放弃与还原都按闸门排队，后到的看到
        已有结局即被拒绝，不会出现「配置写了两遍」或「写进本机了、卡片却记成放弃」。代价是验证（MCP 连接测试、
        模型探活）期间这个 Session 的发送与调度要等它。

        异常:
            UserInputRejectedError: ``CONFIGURATION_INVALID``（条目或密钥不成立）；发起配置不可用，同发送。
            SessionCommandConflictError: ``PROPOSAL_UNAVAILABLE``。
            KeyError: Session 不存在。
        """
        proposals = service_depends.get_configuration_proposal_service()
        agent_id = await asyncio.to_thread(self._input_agent, session_id)
        await asyncio.to_thread(
            service_depends.get_model_config_service().check_launch_config,
            request.modelConfigId,
            request.reasoningEffort,
        )
        space = await asyncio.to_thread(session_runtime_spaces.get_or_create, session_id)
        async with space.async_operation():
            try:
                changes = await proposals.apply(
                    session_id,
                    tool_call_id,
                    [SelectedItem(item.id, item.payload) for item in request.items],
                    request.secrets,
                )
            except ProposalItemError as exc:
                raise UserInputRejectedError("CONFIGURATION_INVALID", str(exc)) from exc
            await self._settle_configuration(
                space,
                tool_call_id,
                changes.outcome,
                request.modelConfigId,
                request.reasoningEffort,
                agent_id,
            )

    async def finish_configuration(
        self, session_id: int, tool_call_id: str, request: FinishConfigurationRequest
    ) -> None:
        """待登录的配置提议在登录授权或跳过之后收尾：重算逐项结局并发出应用消息；与应用同一个闸门。"""
        proposals = service_depends.get_configuration_proposal_service()
        agent_id = await asyncio.to_thread(self._input_agent, session_id)
        space = await asyncio.to_thread(session_runtime_spaces.get_or_create, session_id)
        async with space.async_operation():
            outcome = await asyncio.to_thread(
                proposals.refreshed_after_login, session_id, tool_call_id
            )
            await self._settle_configuration(
                space,
                tool_call_id,
                outcome,
                request.modelConfigId,
                request.reasoningEffort,
                agent_id,
            )

    async def _settle_configuration(
        self,
        space: SessionRuntimeSpace,
        tool_call_id: str,
        outcome: ConfigurationProposalOutcome,
        model_config_id: str,
        reasoning_effort: ReasoningEffort | None,
        agent_id: str,
    ) -> None:
        """写下结局；已应用（没有服务在等登录）时与「你应用了配置」的用户消息同一事务，投递时机同普通发送。

        不分两步的理由同「在这里做」：结局写了消息却没发出，Agent 永远不知道配置变了。还在等登录时只写结局、
        不发消息，等 :meth:`finish_configuration`。调用方已持 ``space`` 的闸门。
        """
        session_id = space.session_id
        proposals = service_depends.get_configuration_proposal_service()
        if outcome.state == "needs_login":

            def write_pending() -> SessionContextRecord:
                with begin_immediate(main_db_factory()) as db:
                    return proposals.settle(session_id, tool_call_id, outcome, db)

            record = await asyncio.to_thread(write_pending)
        else:

            def write_applied(delivery: Delivery) -> SessionContextRecord:
                with begin_immediate(main_db_factory()) as db:
                    record = proposals.settle(session_id, tool_call_id, outcome, db)
                    text, applied = proposals.applied_input(
                        proposals.proposal_of(record), outcome, tool_call_id
                    )
                    body = self._inputs.prepare(
                        session_id,
                        RunCommand(text=text),
                        model_config_id,
                        reasoning_effort,
                        agent_id,
                    )
                    body = body.model_copy(
                        update={
                            "presentation": body.presentation.model_copy(
                                update={"configuration_applied": applied}
                            )
                        }
                    )
                    session_runtime_spaces.enqueue(
                        session_id, SessionMessage.of(body, delivery=delivery), db=db
                    )
                return record

            record = await self._deliver_in_gate(space, queue=False, write=write_applied)
        proposals.publish(record)

    async def dismiss_configuration(self, session_id: int, tool_call_id: str) -> None:
        """不要一张配置提议卡（规则在 ``ConfigurationProposalService.dismiss``）；与应用同一个闸门。"""
        space = await asyncio.to_thread(session_runtime_spaces.get_or_create, session_id)
        async with space.async_operation():
            await asyncio.to_thread(
                service_depends.get_configuration_proposal_service().dismiss,
                session_id,
                tool_call_id,
            )

    async def restore_configuration(self, session_id: int, tool_call_id: str) -> None:
        """还原一张已应用的配置提议（规则在 ``ConfigurationProposalService.restore``）；与应用同一个闸门。"""
        space = await asyncio.to_thread(session_runtime_spaces.get_or_create, session_id)
        async with space.async_operation():
            await asyncio.to_thread(
                service_depends.get_configuration_proposal_service().restore,
                session_id,
                tool_call_id,
            )

    def set_terminal_permission(self, session_id: int, mode: TerminalPermissionMode) -> None:
        """切换会话的终端权限（规则在 ``SessionService.set_terminal_permission_mode``）。"""
        self._sessions.set_terminal_permission_mode(session_id, mode)

    async def send_now(self, session_id: int, message_id: int) -> None:
        """「立即发送」：让一条还没并入的用户输入现在就被处理。

        排队（``next_run``）的原地改为 ``immediate``（``SessionMessageQueue.promote``，身份不变）；插话
        （``immediate``）的不改内容，两者都登记为待 actor 重新判定。随后在同一闸门内投递，并停下本 Session 当前执行中的
        工具调用：新输入已在 mailbox 里，tools_node 会跳过同批还没开始的调用，模型下一步就看到它。停止
        复用单停的信号，只对会轮询取消的工具即时生效（终端、浏览器、MCP 等），读文件、网页抓取这类没有
        取消点的照常跑完。没有执行中的调用（模型在输出、挂起、空闲、停止中）时不打断任何东西：这一行
        由 actor 当作待重判的消息照常判定——挂起被唤醒、空闲开新 Run（停止或失败后留下的插话也由此
        处理）、停止中等驱动落定后再判定，排队投影也随之刷新。

        异常:
            SessionCommandConflictError: ``MESSAGE_CONSUMED``（消息已不在队列中，或不是用户输入）。
            UserInputRejectedError: 这条输入的模型已从配置删除（``MODEL_CONFIG_UNAVAILABLE``）等，同发送。
            KeyError: Session 不存在。
        """
        space = await asyncio.to_thread(session_runtime_spaces.get_or_create, session_id)
        async with space.async_operation():
            await asyncio.to_thread(self._make_immediate, session_id, message_id)
            await space.actor.accept_immediate_input()
            interrupted = tool_call_cancellation_registry.running_call(session_id)
            if interrupted is not None and not self._cancel_call(
                session_id, interrupted, StopCause.USER_MESSAGE
            ):
                interrupted = None
            if interrupted is not None:
                # 停下了在途调用：这条输入打断过工作，之后再撤回要告诉模型（见 ``SessionActor.withdraw_input``）。
                await asyncio.to_thread(self._queue.mark_interrupted_work, session_id, [message_id])
        log.info(
            "queued_message_sent_now",
            extra={
                "msg": "用户输入改为立即处理",
                "data": {
                    "session_id": session_id,
                    "message_id": message_id,
                    "interrupted_call_id": interrupted,
                },
            },
        )

    def _make_immediate(self, session_id: int, message_id: int) -> None:
        # 先认 Session：队列对不存在的 Session 只是「没有这一行」，会被说成 MESSAGE_CONSUMED 而不是 404。
        self._sessions.get_session(session_id)
        with main_db_factory().begin() as db:
            promoted = self._queue.promote(db, session_id, message_id)
            if promoted is None:
                raise SessionCommandConflictError(
                    "MESSAGE_CONSUMED", "这条消息已不在队列中", retryable=False
                )
            # 与发送同一道准入：模型已删除的输入开不了 Run（调度会跳过它），在这里拒绝、事务回滚，
            # 用户才知道要编辑或删除它，而不是点了没反应。
            launch = cast(UserInputBody, promoted.body).launch
            service_depends.get_model_config_service().check_launch_config(
                launch.model_config_id, launch.reasoning_effort
            )

    async def delete_queued(self, session_id: int, message_id: int) -> None:
        """删除一条还没并入的用户输入（排队的或插话，编辑也经这里移出）。

        在 Session 闸门内交给 actor（``SessionActor.withdraw_input``）：投递也在闸门内，删除与投递因此
        不会交错，mailbox 里不会留下已删除输入的副本。

        异常:
            SessionCommandConflictError: ``MESSAGE_CONSUMED``（消息已不在队列中，或不是用户输入）。
            KeyError: Session 不存在。
        """
        # 先认 Session：队列对不存在的 Session 只是「没有这一行」，会被说成 MESSAGE_CONSUMED 而不是 404。
        await asyncio.to_thread(self._sessions.get_session, session_id)
        space = await asyncio.to_thread(session_runtime_spaces.get_or_create, session_id)
        async with space.async_operation():
            await asyncio.to_thread(space.actor.withdraw_input, message_id)
        # 用户输入本来就投影在排队区，删除后由这里刷新（可能附带的撤回通知不投影）。
        await asyncio.to_thread(self._states.refresh_queued_messages, session_id)

    async def withdraw(self, session_id: int, message_id: int) -> None:
        """撤回最新一条已并入的用户输入开启的回合（语义见 ``TurnWithdrawalService``），不开新 Run。

        编辑不是后端命令：前端撤回后把正文（含胶囊指针）放回输入框，改完照常发送。
        只在 Session 静止（``idle``）时接受，不替用户停止：运行中的 Run 用的是 ``begin_run`` 时建好的
        内存上下文，看不到库里的移出，会继续回答被撤回的消息。前端只在 activity 为终态时开放入口，
        这里是最后一道守卫。静止看 actor 的执行阶段而不是 Run 状态：Run 落定终态后执行者还在收尾，
        此时改 context 会与它交错；判定在 Session 闸门内，与 actor 的推进互斥。

        异常:
            SessionCommandConflictError: ``WITHDRAW_TARGET_STALE``（目标不是最新一条用户输入）、
                ``RUN_NOT_STOPPED``（Session 仍在运行、挂起或执行者尚在收尾）。
            KeyError: Session 不存在。
        """
        await asyncio.to_thread(self._sessions.get_session, session_id)
        space = await asyncio.to_thread(session_runtime_spaces.get_or_create, session_id)
        async with space.async_operation():
            if await space.actor.phase() != "idle":
                raise SessionCommandConflictError(
                    "RUN_NOT_STOPPED", "当前运行尚未停止，请停止后再撤回"
                )
            await asyncio.to_thread(
                service_depends.get_turn_withdrawal_service().withdraw, session_id, message_id
            )
        # 移出的行要从前端消失：按 canonical 记录重建并发布整份快照。
        await asyncio.to_thread(self._states.republish_from_canonical, session_id)

    async def decide_terminal(
        self, session_id: int, request_id: str, decision: Literal["approve", "reject"]
    ) -> None:
        """与新输入共用展示会话闸门，直接裁决原调用；不入队、不新开 Run。"""
        space = await asyncio.to_thread(session_runtime_spaces.get_or_create, session_id)
        async with space.async_operation():
            # 入队成功后的 HTTP 调用可能已断开；批准同样先交给 Actor 投递已提交输入。
            await space.actor.accept_immediate_input()
            await asyncio.to_thread(terminal_approvals.decide, session_id, request_id, decision)

    async def resume(self, session_id: int) -> None:
        """最新 Run 为 cancelled / failed 时从 prepare_input 续跑。

        异常:
            SessionCommandConflictError: ``RUN_NOT_RESUMABLE``。
            KeyError: Session 不存在。
        """
        await asyncio.to_thread(self._sessions.get_session, session_id)
        space = await asyncio.to_thread(session_runtime_spaces.get_or_create, session_id)
        await space.actor.resume()

    async def cancel(self, session_id: int) -> None:
        """用户停止 Session：交给 Session 的 actor（运行中打信号，挂起的 Run 直接迁移为 cancelled）。

        用户停止只打断当前驱动：后台工作与子 Session 照常运行（见 ``SessionActor.cancel``）。停后台命令走
        调用级的 :meth:`cancel_tool_call`，停子 Session 就是对它本身发停止。「用户已停止」通知由下一次驱动
        从结束原因推导。

        异常:
            KeyError: Session 不存在。
        """
        await asyncio.to_thread(self._sessions.get_session, session_id)
        space = await asyncio.to_thread(session_runtime_spaces.get_or_create, session_id)
        # 只撤本会话自己发起的：用户停止不动子 Session，子 Agent 显示在这里的批准留给用户处理。
        terminal_approvals.cancel_originated(session_id, StopCause.USER_STOPPED_SESSION)
        await space.actor.cancel()

    def cancel_tool_call(self, session_id: int, tool_call_id: str) -> None:
        """取消一次工具调用。

        这次调用登记了后台结果时撤销登记，不要求 Run 在执行（后台工作本来就在 Run 之外）：前台条目
        由撤销回调唤醒工具线程、以取消结果收尾；后台条目回投取消结论：有活动 Run 就交给它（不论
        登记它的是哪个 Run）；Session 空闲时先结算占位，结论留在队列里：委派子会话凭它开 Run 收尾（它欠派生方
        汇报），其余随下一次推进并入。
        没有登记时只中止本 Session 当前执行中的那次调用（执行器登记）：没开始、已结束或不存在的调用
        不受理，挂起的 Run 没有执行者，自然也没有执行中的调用。

        异常:
            KeyError: Session 不存在。
            SessionCommandConflictError: ``TOOL_CALL_NOT_CANCELLABLE``（没有可取消的对象：调用已结束、
                已标记过取消、还没开始或不存在）。
        """
        self._sessions.get_session(session_id)
        if not self._cancel_call(session_id, tool_call_id, StopCause.USER_STOPPED_CALL):
            raise SessionCommandConflictError(
                "TOOL_CALL_NOT_CANCELLABLE", "这次工具调用已结束或已在取消", retryable=False
            )

    @staticmethod
    def _cancel_call(session_id: int, tool_call_id: str, cause: StopCause) -> bool:
        """单停一次调用：先撤它的终端审批，再停后台作业或当前执行中的调用；没有可停的返回 False。

        ``cause`` 区分用户点停止与用户插话（立即发送），模型据此知道该不该回应新消息。"""
        return terminal_approvals.cancel_call(
            session_id, tool_call_id, cause
        ) or command_results.request_cancel(session_id, tool_call_id, cause)

    def background_tool_call(self, session_id: int, tool_call_id: str) -> None:
        """把一次前台等待中的工具调用转到后台；结论以后作为 ``background_result`` 回投。

        异常:
            KeyError: Session 不存在。
            SessionCommandConflictError: ``TOOL_CALL_NOT_DETACHABLE``（没有这次调用的前台等待）。
        """
        self._sessions.get_session(session_id)
        # 结论与转后台的先后由登记表在锁内裁决。
        if command_results.detach(session_id, tool_call_id) != "detached":
            raise SessionCommandConflictError(
                "TOOL_CALL_NOT_DETACHABLE", "这次工具调用已结束或不能转到后台", retryable=False
            )

    async def decide(self, session_id: int, tool_call_id: str, request: DecisionRequest) -> None:
        """用户对一次等待决定的工具调用作出决定：校验与入队归 ``ToolDecisionService``，
        不等工具执行。

        异常:
            KeyError: Session 不存在。
            SessionCommandConflictError: ``DECISION_NOT_AWAITED`` / ``DECISION_ALREADY_SUBMITTED``。
            UserInputRejectedError: ``DECISION_DATA_INVALID``（载荷不符合工具声明的形状）。
        """
        await asyncio.to_thread(self._sessions.get_session, session_id)
        await asyncio.to_thread(
            service_depends.get_tool_decision_service().submit,
            session_id,
            tool_call_id,
            request.decision,
            feedback=request.feedback,
            data=request.data,
        )

    # ── 订阅与历史分页 ────────────────────────────────────────────────────────

    def attach(self, session_id: int) -> AsyncIterator[str]:
        """订阅 Session 的 SSE 记录：先推 full 帧（Session 还没有 Run 也推），之后持续推送，跟随最新 Run 的变化。

        异常:
            KeyError: Session 不存在（在开始流之前同步抛出，API 层据此回 404）。
        """
        self._sessions.get_session(session_id)
        return self._stream.sse_records(session_id)

    def get_history_page(self, session_id: int, end: int) -> HistoryPage:
        """完整历史中位置 ``end`` 之前的一页（前端往上翻时取）。

        异常:
            KeyError: Session 不存在。
            ValueError: ``end`` 来自已被替换的完整快照，页位置已失效。
        """
        self._sessions.get_session(session_id)
        return self._states.get_history_page(session_id, end)
