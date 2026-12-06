"""Session 级调度者：每个 Session 一个，常驻监听外部队列，按 Run 状态投递、唤醒或开新 Run。

actor 随 ``SessionRuntimeSpace`` 物化而创建，由注册表在事件循环上拉起，常驻到 Session 删除或进程
关闭。它不是消息事实源：消息在外部队列（``session_messages``），取消意图在
``cancellation_registry``，Run 状态在 Run 表；每次醒来都重读事实源，再交给
``dispatch_policy`` 判定。

几条约束决定了它的形状：

- **只等外部队列，按水位等新消息。** 投递不删行，``prepare_input`` 写 context 时才确认删除；若按
  「队列非空」醒来，尚未被消费的行会让 loop 空转、反复投递。水位之后的消息才算新到达，只有它们
  触发推进；残留消息随下一次推进一并投递。
- **执行不阻塞 loop。** Run 作为子 asyncio task 运行，loop 继续监听：运行中到达的 ``immediate``
  消息能及时投进 Session 级 mailbox。执行结束时若队列里还有未消费的消息，按刚结束的 Run 状态再推进
  一次：完成、挂起时接续剩余消息（新 Run 只取一条用户输入，排队消息因此一轮一条依次处理）；
  取消、失败不自动接续，持续失败也不会空转。
- **停止期间先等执行落定再判定。** 已发起停止时 loop 醒来不往即将作废的 mailbox 投递，而是等这次
  执行（含收尾）结束，再按 ``idle`` 照常判定：用户停下后又发的消息就是这一轮的新消息，自然开新
  Run；停止前排着的不是新消息，不自己跑起来。
- **谁能让会话动起来。** 空闲时开新 Run 受自动续跑额度约束（``AutoRunBudget``，每次空闲推进读最近的
  Run 算出）：主人的消息随时能开，其余的连续到上限、或上一个 Run 被停止 / 失败后就扣在队列里。
- **「判定 + 启动执行」在 Session 闸门内串行。** loop、执行结束后的接续与 HTTP 的恢复命令都在闸门内
  读 Run 状态再启动，同一 Session 不会出现两个执行者；闸门同时与删除、fork 互斥。执行期间不持闸门。
- **执行阶段单一判定。** Run 状态（持久化业务事实）与执行登记（进程内是否有执行者）只在
  :meth:`_phase` 合成一个阶段（driving / suspended / idle），调度、取消、恢复与 HTTP 侧的
  活动判断都只看阶段，不各自组合两者：执行者的释放滞后于 Run 落定。
- **执行登记归 ``SessionExecution``。** 至多一个后台执行，以及取消信号「有执行者才打、注销执行时取走」
  的不变量都在那里；actor 只决定何时启动、释放后怎么处理（:meth:`_after_drive`）。
- **取消编排归 actor。** 停止有两种语义（见 :meth:`_cancel`）：用户停止只打断当前驱动，后台工作与
  子 Session 照常运行（委派子会话例外，连同下游收回）；上游停止另外收回这个 Session 交出去的一切
  （``SessionRecall``）。有执行者就交给
  ``SessionExecution.cancel`` 打信号，工作流在检查点落定；挂起的 Run 没有执行者，在闸门内直接迁移为
  cancelled。上游停止下游从工具或工作线程发起，经 :meth:`request_recall` 先记下收回截止、再投递到
  actor 所在的事件循环、不等待。
"""

from __future__ import annotations

import asyncio
import contextlib
from typing import TYPE_CHECKING, cast

from app.common.config.constant import Constant
from app.common.config.logging.logger import log
from app.core.context.context_store import ContextStore
from app.core.events import SessionQueueChangedEvent
from app.core.events.event_sink import event_sink
from app.core.orchestration.reporting import DerivedReport
from app.core.orchestration.session_recall import SessionRecall
from app.core.orchestration.stop_policy import StopPolicy
from app.core.session_execution import SessionExecution
from app.core.tool.placeholder_settlement import RUN_STOPPED_REASON, settle_queued_results
from app.core.tool.terminal_approval.pending_terminal_approval import PendingTerminalApproval
from app.core.tool.terminal_approval.terminal_approval_registry import terminal_approvals
from app.core.workflow.auto_run_budget import AutoRunBudget
from app.core.workflow.cancel.run_cancellation_registry import (
    CancelReason,
    cancel_end_reason,
)
from app.core.workflow.dispatch_policy import Action, Deliver, Phase, StartRun, Stay, Wake
from app.core.workflow.message_queue.message_bodies.notice import NoticeBody
from app.core.workflow.message_queue.pending_messages import PendingMessages
from app.core.workflow.message_queue.session_message import Delivery, SessionMessage
from app.core.workflow.user_decision.decision_expiry import (
    UNANSWERED_REASON,
    ExpiryCause,
    expire_decisions_after_run,
    expired_notice,
)
from app.models.run.run_record import RunRecord
from app.models.run.run_status import (
    CONTINUE_AFTER_STATUSES,
    TERMINAL_RUN_STATUSES,
    RunStatus,
    RunTransition,
)
from app.models.session.session_command_errors import SessionCommandConflictError
from app.models.session.session_record import SessionRecord
from app.service import depends as service_depends
from app.storage.store_engines import main_db_factory

if TYPE_CHECKING:
    from concurrent.futures import Future

    from app.session_runtime.session_runtime_space import SessionRuntimeSpace


class SessionActor:
    """一个 Session 的调度者；``start`` / ``stop`` 等方法只能在事件循环线程调用。"""

    def __init__(self, space: SessionRuntimeSpace) -> None:
        self.session_id = space.session_id
        self._space = space
        # Session 级投递通道（space 持有）：每次开始执行时清空，运行中 loop 往里投递，prepare_input 取光。
        self.mailbox = space.mailbox
        # 上游停止时收回交出去的工作；actor 只决定何时调用。
        self._recall = SessionRecall(self.session_id)
        # 有执行者时收回的后台调用：驱动释放时再结算一次（见 :meth:`_recall_work`）。
        self._recalled: dict[str, dict[str, object] | None] = {}
        # 执行登记：至多一个后台执行，释放后回到 :meth:`_after_drive`。
        self._execution = SessionExecution(self.session_id, self.mailbox, self._after_drive)
        self._loop_task: asyncio.Task[None] | None = None
        # actor 所在的事件循环，排队拉起（:meth:`schedule_start`）或 ``start`` 时记下；:meth:`request_recall`
        # 据此从任意线程投递停止。
        self._event_loop: asyncio.AbstractEventLoop | None = None
        # 已判定过的最大消息 id：之后入队的才算新消息（原地改过的由队列另行交回，见 ``QueueRead``）。
        # 外部队列「取出不删除」：行要等 prepare_input 写进 context 时才确认删除
        self._watermark = 0
        self._stopping = False
        # 见 :meth:`_stop_policy`。
        self._stop_policy_cached: StopPolicy | None = None
        # loop 停下后置位：删除流程等它再删，进程关闭时也置位。
        self.stopped = asyncio.Event()

    # 协作者按需取进程单例，不在构造时取：space 在快照读取等许多路径上物化，构造 actor 不应
    # 牵出整套 Run / Session service 的装配。
    @property
    def _ledger(self):
        return service_depends.get_run_ledger()

    @property
    def _sessions(self):
        return service_depends.get_session_service()

    @property
    def _queue(self):
        return service_depends.get_session_message_queue()

    # ── 生命周期 ──────────────────────────────────────────────────────────

    def schedule_start(self, loop: asyncio.AbstractEventLoop) -> None:
        """把 :meth:`start` 排到 ``loop`` 上；任意线程可调。

        事件循环在排队这一刻就记下，不等 ``start`` 真正执行：工作线程物化 space 后紧接着就可能
        :meth:`request_recall`，那时 ``start`` 还排在循环上，没有循环可投递就会把收回的停止丢掉。
        """
        self._event_loop = loop
        loop.call_soon_threadsafe(self.start)

    def start(self) -> None:
        """在当前事件循环上拉起监听 loop；重复调用无效果。

        loop 停下（正常停止或异常退出）后不自动重建：``stopped`` 置位后由调用方决定怎么办，
        不在故障根因仍在时反复拉起同一个 loop。
        """
        if self._loop_task is None:
            self._event_loop = asyncio.get_running_loop()
            self._loop_task = self._event_loop.create_task(self._loop())
            # 兜底：漏出 ``_loop`` 的异常在这里留下日志，不留无人取回失败的 session。
            self._loop_task.add_done_callback(self._on_loop_done)

    async def stop(self) -> None:
        """Session 即将删除：停止当前执行并等它落定，再停下 loop。不调度后续 Run。

        不收回：删除入口已停下整棵派生子树，后台工作在删除提交后撤销——删除没提交时
        Session 仍在，交出去的工作不该丢。
        """
        self._stopping = True
        if self._execution.cancel("parent"):
            await self._execution.wait_released()
        await self._cancel_loop()

    async def abort(self) -> None:
        """进程关闭：直接取消执行与 loop，不等工作流落定；遗留 running Run 由下次启动收敛。"""
        self._stopping = True
        await self._execution.abort()
        await self._cancel_loop()

    async def _cancel_loop(self) -> None:
        if self._loop_task is not None and not self._loop_task.done():
            self._loop_task.cancel()
            with contextlib.suppress(asyncio.CancelledError):
                await self._loop_task
        self._halt_loop()

    def _halt_loop(self) -> None:
        """loop 不再推进：置位 ``stopped`` 并唤醒等待方。

        正常停止与异常退出共用这一个终态——对外没有区别，区别只体现在日志事件上。停止不可逆，
        不自动重建 loop。
        """
        self.stopped.set()

    def _on_loop_done(self, done: asyncio.Task[None]) -> None:
        """loop 结束的兜底：异常退出在这里落一条日志并进入停止态，不留静默死掉的调度器。"""
        if done.cancelled():
            return
        error = done.exception()
        if error is None:
            return
        log.error(
            "session_actor_loop_crashed",
            extra={
                "msg": "Session 调度器异常退出，已停止推进",
                "data": {"session_id": self.session_id},
            },
            exc_info=error,
        )
        self._halt_loop()

    # ── 监听与推进 ────────────────────────────────────────────────────────

    async def _loop(self) -> None:
        """常驻监听：按水位等新消息，醒来后推进一次；单轮推进失败只记录，不杀死 loop。

        醒来时读到的 ``fresh`` 回答「这次是什么把我叫醒的」（水位之后入队的与待重判的），只有它们触发
        推进；「现在队列里有什么」由 :meth:`_advance` 在闸门内重读，残留消息随推进一并投递。已发起
        停止时先等本次执行（含收尾）落定再判定，避免往即将作废的 mailbox 投递。

        读队列本身失败（库不可用、行反序列化失败、停止中等待执行失败）时不重试：记录后进入
        :meth:`_halt_loop` 的停止态，让「调度器不可用」成为一个明确、可观察的事实，而不是把失败
        伪装成还在等待。
        """
        while True:
            try:
                read = await self._queue.wait_unhandled(self.session_id, self._watermark)
                fresh, self._watermark = read.fresh, read.watermark
                if self._execution.stopping:
                    # 停止中：等执行与收尾结束再判定；loop 被取消时不连带取消执行。
                    await self._execution.wait_released()
            except Exception:
                log.exception(
                    "session_actor_loop_failed",
                    extra={
                        "msg": "Session 调度器读队列失败，已停止推进",
                        "data": {"session_id": self.session_id},
                    },
                )
                self._halt_loop()
                return
            try:
                await self._advance(fresh)
            except Exception:
                # 单轮失败只记录，不杀死 loop：队列行仍在，下一次被新消息唤醒时随之一并重读。水位已经
                # 前移，否则待处理行会让 ``wait_unhandled`` 立刻返回、loop 空转。
                log.exception(
                    "session_actor_advance_failed",
                    extra={"msg": "Session 调度推进失败", "data": {"session_id": self.session_id}},
                )

    async def _advance(self, woken_by: list[SessionMessage]) -> None:
        """在 Session 闸门内按 ``Action.decide`` 推进一次：投递、唤醒、新开 Run 或不动。

        ``woken_by`` 是闸门外读到的、触发这次推进的消息，只用来认「哪些是新的」；判定用的队列在闸门内
        重读。闸门外的快照可能已过期：拿到闸门之前，另一次推进开出的驱动可能已消费其中的输入并结束，
        按快照判定会再按那条输入开一个 Run——它拿不到输入（``prepare_input`` 跳过已确认的行），模型却
        照样被请求、凭空再回答一次。所以新消息也只认重读时仍在队列里的。

        新开与唤醒都是先提交 Run 迁移、再登记执行；中间同步投影的事件不会抛出（消费失败由 sink 端口兜住，
        见 ``core.events.event_sink``），所以提交了的 running Run 一定接着有执行者。
        """
        if self._stopping:
            return
        if woken_by:
            # 有新消息入队：交出「队列变了」的事实，由消费方把排队投影同步到队列现状（入队方可能在
            # 自己的事务里写入，提交后才由这里读到）。
            await asyncio.to_thread(event_sink(), SessionQueueChangedEvent(session_id=self.session_id))
        async with self._space.async_operation():
            action, current, pending_messages = await asyncio.to_thread(
                self._judge, {cast(int, message.id) for message in woken_by}
            )
            if isinstance(action, Stay) and action.held:
                log.info(
                    "session_auto_run_held",
                    extra={
                        "msg": "自动续跑额度用完（连续自动 Run 到上限，或上一个 Run 被停止、失败），"
                        "消息留在队列里等主人",
                        "data": {"session_id": self.session_id, "message_ids": [m.id for m in woken_by]},
                    },
                )
            if isinstance(action, StartRun | Stay) and action.unavailable:
                log.warning(
                    "session_actor_model_unavailable",
                    extra={
                        "msg": "输入的模型已从配置删除，这些输入留在队列里、不开新 Run",
                        "data": {"session_id": self.session_id, "models": list(action.unavailable)},
                    },
                )
            if isinstance(action, Deliver):
                await self._deliver(action.messages)
            elif isinstance(action, Wake):
                woken = await asyncio.to_thread(
                    self._ledger.transition, cast(RunRecord, current).id,
                    RunTransition.WAKE,
                )
                if woken is not None:
                    self._start(woken, pending_messages.immediate(), preceding_run=None)
            elif isinstance(action, StartRun):
                # 新 Run 只改当前活动：``create_run`` 提交后投影 RunInitializedEvent，前端经
                # 增量收到，不重建、不推整份快照（长对话里每轮重发全部历史）。
                run = await asyncio.to_thread(
                    self._ledger.create_run, self.session_id, action.launch, action.opened_by
                )
                self._start(run, pending_messages.for_new_run(action.input), preceding_run=current)

    def preview(self, message_id: int) -> Action:
        """把刚入队的这条消息当作新到达的，判定 actor 会怎么推进；调用方持 Session 闸门（同步，工作线程里调）。

        给发消息的工具如实说明去向（``session_send``）：与 :meth:`_advance` 共用同一次读事实与 ``Action.decide``，
        不另抄一份规则——额度、阶段、模型可用性改了，预告跟着变。闸门在调用方手里，判定到 loop 真正推进之间
        没有别的推进插进来；只有停止（``_stopping``）会让 loop 推迟到停止落定后再判定。
        """
        return self._judge({message_id})[0]

    def would_advance(self) -> bool:
        """队列里现有的消息会不会让这个 Session 再推进一次（开新 Run、唤醒或投给执行者）；同步读库，不持闸门。

        给「派生 Session 有没有了结」用（``OutstandingWork.session_open``）：下级的汇报刚投进来、actor 还没开出 Run
        的那一刻，它的 Run 已落定，但它马上会再跑、再汇报。与推进共用 :meth:`_judge`，额度用完扣下的不算。
        把队列里的消息都当作新到达的来判定，与 loop 只判定水位之后的不完全一样：上一个 Run 失败后残留的派生方
        消息会被算作「会推进」，而 loop 不会再拿它开 Run。用户停止委派子会话时这类消息已随收回作废，只剩失败
        这一种，低概率、界面上可见，接受。
        """
        pending = self._queue.pending_nowait(self.session_id)
        if not pending:
            return False
        action = self._judge({cast(int, message.id) for message in pending})[0]
        return isinstance(action, StartRun | Wake) or (isinstance(action, Deliver) and bool(action.messages))

    def _judge(self, woken_ids: set[int]) -> tuple[Action, RunRecord | None, PendingMessages]:
        """在闸门内读队列、当前 Run、可用模型与（空闲时的）自动续跑额度，交给 ``Action.decide``；同步读库。

        ``woken_ids`` 只用来认「哪些是新的」，新消息也只认重读时仍在队列里的（见 :meth:`_advance`）。
        """
        pending = self._queue.pending_nowait(self.session_id)
        fresh = [message for message in pending if message.id in woken_ids]
        current = self._sessions.require_current_run(self.session_id)
        available = service_depends.get_model_config_service().available_ids()
        pending_messages = PendingMessages.of(pending)
        phase = self._phase(current)
        # 额度只在空闲时开新 Run 处用到：其余阶段不读库。
        budget = (
            AutoRunBudget.of(self._ledger.latest_runs(self.session_id, AutoRunBudget.LIMIT))
            if phase == "idle"
            else AutoRunBudget(exhausted=False)
        )
        action = Action.decide(
            phase,
            current,
            pending_messages,
            fresh,
            available,
            budget,
            owes_report=phase == "idle" and self._load_stop_policy().owes_report,
        )
        return action, current, pending_messages

    async def user_input_delivery(self, *, queue: bool) -> Delivery:
        """调用方持输入准入闸门；按用户意图、执行阶段和此页面的真实等待决定并入时机。"""
        phase = await self.phase()
        awaits_reply = phase == "suspended" and await asyncio.to_thread(
            service_depends.get_tool_decision_service().awaits_user_reply, self.session_id
        )
        return self._send_delivery(
            phase,
            queue=queue,
            awaits_user_reply=awaits_reply,
            awaits_terminal_approval=bool(terminal_approvals.displayed(self.session_id)),
        )

    @staticmethod
    def _send_delivery(
        phase: Phase, *, queue: bool, awaits_user_reply: bool, awaits_terminal_approval: bool
    ) -> Delivery:
        """用户发送一条消息时的并入时机：默认 ``immediate``，用户要求排队才可能 ``next_run``。

        - 没要求排队：``immediate``。驱动中是插话，下一次模型请求前并入；挂起（含只等后台结果）时
          唤醒同一个 Run；空闲时开新 Run。
        - 要求排队，但 Session 空闲：``immediate``。没有要等的 Run；取消后队列里可能还留着旧的排队
          消息，新发送的这条应先跑（见 ``PendingMessages.next_input``）。
        - 要求排队，但挂起且有决定在等用户回应（提问）：``immediate``。排到 Run 结束后，Run 又在等这句
          回应，会互相等死；用户没答、直接说了新的话，这句话就是回应，提问随它开启的新回合作废。
        - 要求排队，但有终端批准在此页面等待：``immediate``，新输入取代尚未批准的旧调用。
        - 其余（驱动中、只在等后台结果的挂起）：``next_run``，当前 Run 正常结束后依次处理；被停止或失败时
          不自动接续（理由见 ``CONTINUE_AFTER_STATUSES``）。
        """
        if (
            not queue
            or phase == "idle"
            or awaits_terminal_approval
            or (phase == "suspended" and awaits_user_reply)
        ):
            return "immediate"
        return "next_run"

    async def accept_immediate_input(self) -> None:
        """立即用户输入提交后，在同一准入闸门内投递，再解除旧审批等待。

        全量读取已提交队列以保持用户输入与后台结果的既有顺序；loop 后续重复投递由 mailbox 去重。
        """
        pending = await asyncio.to_thread(self._queue.pending_nowait, self.session_id)
        immediate = PendingMessages.of(pending).immediate()
        if self.driving and not self._execution.stopping:
            await self._deliver(immediate)
        elif any(m.kind == "user_input" for m in immediate):
            PendingTerminalApproval.supersede(self.session_id)

    async def _deliver(self, messages: list[SessionMessage]) -> None:
        """首次投递用户输入后撤销旧审批；HTTP 接管和常驻 loop 共用此真实投递边界，调用方持 Session 闸门。

        撤销了这个会话自己的审批，输入就打断过在途工作（``mark_interrupted_work``）：闸门内行一定还在，
        标记必然成立。
        """
        user_ids: list[int] = []
        for message in messages:
            if self.mailbox.post(message) and message.kind == "user_input":
                user_ids.append(cast(int, message.id))
        if not user_ids:
            return
        if PendingTerminalApproval.supersede(self.session_id):
            await asyncio.to_thread(self._queue.mark_interrupted_work, self.session_id, user_ids)
        log.info(
            "user_input_delivered",
            extra={
                "msg": "立即用户输入已投递，旧终端审批已收敛",
                "data": {"session_id": self.session_id, "message_ids": user_ids},
            },
        )

    def withdraw_input(self, message_id: int) -> None:
        """用户删除一条还没并入的输入（删除、编辑前的移出）：投递（:meth:`_deliver`）的逆操作；调用方持
        Session 闸门，工作线程执行。

        删行、拿掉 mailbox 里的副本在同一闸门内完成，副本因此始终是外部队列的子集：闸门内的判定方
        （审批让位、投递）看到的副本就是事实，闸门外的判定方（同批调用、提问作废）另由
        ``mark_interrupted_work`` 的条件更新裁决。输入已打断过在途工作时，同一事务投一条 session 级通知
        告诉模型它被撤回了——让位的结果已写进上下文，不说的话模型会去找一条不存在的消息；没打断过的
        就像没发过，不告诉模型。

        异常:
            SessionCommandConflictError: ``MESSAGE_CONSUMED``（已并入，或不是用户输入），事务回滚、行保留。
        """
        with main_db_factory().begin() as db:
            withdrawn = self._queue.withdraw(db, self.session_id, message_id)
            if withdrawn is None or withdrawn.kind != "user_input":
                raise SessionCommandConflictError(
                    "MESSAGE_CONSUMED", "这条消息已不在队列中", retryable=False
                )
            if withdrawn.interrupted_work:
                self._queue.put(self.session_id, SessionMessage.of(self._withdrawn_notice()), db=db)
        self.mailbox.discard(message_id)
        log.info(
            "user_input_withdrawn",
            extra={
                "msg": "还没并入的用户输入已撤回",
                "data": {
                    "session_id": self.session_id,
                    "message_id": message_id,
                    "interrupted_work": withdrawn.interrupted_work,
                },
            },
        )

    @staticmethod
    def _withdrawn_notice() -> NoticeBody:
        """告诉模型：让它停下工作的那条用户输入被撤回了，不会到达。正文不复述被撤回的内容。"""
        return NoticeBody(
            content=(
                "The user withdrew a message they sent while you were working; it will not arrive. "
                "Work that yielded to it did not happen: tool calls stopped because the user sent a new "
                "message were not run, and a terminal approval or question it ended stays ended. "
                "Continue from the current state."
            ),
            notice_kind="input_withdrawn",
        )

    def cancel_drive(self, run_id: int) -> None:
        """停止指定 Run 的这次驱动（在事件循环上）：迟到的请求不误伤后来的 Run，不收回后台工作。"""
        self._execution.cancel_drive(run_id)

    def request_cancel_drive(self, run_id: int) -> None:
        """从工具线程发起 :meth:`cancel_drive`，只投递、不等待；运行中的工具调用保证 actor 在事件循环上。"""
        cast(asyncio.AbstractEventLoop, self._event_loop).call_soon_threadsafe(
            self.cancel_drive, run_id
        )

    async def cancel(self) -> None:
        """用户停止这个 Session（打断，语义见 :meth:`_cancel`）；只发起停止，不等执行落定。

        上游收回不走这里，走 :meth:`request_recall`：收回必须先记下持久的收回截止，绕过它的
        ``parent`` 停止会让已写完成的 Run 照样汇报。

        异常:
            KeyError: Session 不存在。
        """
        await self._cancel("user")

    async def _cancel(self, reason: CancelReason) -> None:
        """停止这个 Session；只发起停止，不等执行落定。重复取消幂等。

        两种语义按 ``reason`` 区分：

        - ``user``（打断）：只停当前执行或挂起的 Run。侧栏会话的后台工作与子 Session 都不动——它们属于
          Session，照常跑完，结论扣在队列里等用户下次开口（上一个 Run 被停止，自动续跑额度为 0，见
          ``AutoRunBudget``）；要停它们各按自己的入口。委派子会话例外，连同下游一起收回（规则见
          ``StopPolicy``）。Session 空闲时只有这一种情况要做事。
        - ``parent``（收回）：上游不再需要这个 Session 的任何结果，在打断之外收回它交出去的一切
          （``SessionRecall``）。有执行者时先打信号再收回：信号在时登记表拒收新登记、不交付结论（见
          ``command_results``），收回之后这次驱动不会再留下后台工作；挂起的 Run 先收回再迁移：迁移之后
          才到的结论会被 loop 当作新消息开出新 Run。

        有执行者时打信号，由工作流在检查点落定、收尾时接续；挂起的 Run 没有执行者，在闸门内直接迁移为
        cancelled。快路径只打断、不发布状态：阶段仍是 ``driving``，等待方不必被唤醒。

        异常:
            KeyError: Session 不存在。
        """
        if self._execution.cancel(reason):
            if (await self._stop_policy()).recalls_work(reason):
                await self._recall_work(driving=True)
            return
        async with self._space.async_operation():
            # 拿闸门期间可能已开出新执行：重新判定，不让信号落空或残留。
            if self._execution.cancel(reason):
                if (await self._stop_policy()).recalls_work(reason):
                    await self._recall_work(driving=True)
            else:
                await self._cancel_suspended(reason)

    async def _stop_policy(self) -> StopPolicy:
        """这个 Session 的停止规则（``StopPolicy``）；派生关系创建后不变，读一次记下。"""
        if self._stop_policy_cached is None:
            self._stop_policy_cached = await asyncio.to_thread(self._load_stop_policy)
        return self._stop_policy_cached

    def _load_stop_policy(self) -> StopPolicy:
        """同步版本，给工作线程里的判定（:meth:`_judge`）用。"""
        if self._stop_policy_cached is None:
            self._stop_policy_cached = StopPolicy(self._sessions.get_session(self.session_id))
        return self._stop_policy_cached

    def request_recall(self) -> None:
        """上游收回这个 Session（撤销委派、撤回回合、收回向下传播）：先记下收回截止，再发起 ``parent`` 停止。

        截止（``SessionRecall.mark_cutoff``）在返回前提交，挡住停止赶不上的 Run 的汇报，调用方随后的写事务
        （撤回）一定排在它之后；要写库，须在工作线程里调用。停止只投递、不等待：调用方多在工作线程里，
        ``SessionRecall`` 还持着自己的闸门，等对方会父子互等。没有事件循环（装配之前、退出中）时记录后放弃，
        截止照样记下：前者没有执行可停，后者遗留的 running Run 由下次启动收敛。

        异常:
            KeyError: Session 不存在。
        """
        self._recall.mark_cutoff()
        loop = self._event_loop
        if loop is None or loop.is_closed():
            log.warning(
                "session_cancel_request_dropped",
                extra={
                    "msg": "actor 未在运行的事件循环上，放弃发起停止",
                    "data": {"session_id": self.session_id, "reason": "parent", "started": loop is not None},
                },
            )
            return
        future = asyncio.run_coroutine_threadsafe(self._cancel("parent"), loop)
        future.add_done_callback(self._log_cancel_failure)

    def _log_cancel_failure(self, done: Future[None]) -> None:
        if not done.cancelled() and done.exception() is not None:
            log.error(
                "session_cancel_failed",
                extra={"msg": "发起停止 Session 失败", "data": {"session_id": self.session_id}},
                exc_info=done.exception(),
            )

    async def _recall_work(self, *, driving: bool) -> None:
        """收回交出去的工作并结算被撤销的后台卡片。

        有执行者时同一批工具的占位行要等 observe 写入，此刻结算会扑空：先把被撤销的调用记下、交给
        :meth:`_after_drive` 在驱动释放后再结算一次，再立即结算已写入的行。记下必须在立即结算之前——
        结算要 await，驱动可能在这期间释放；早于记下就释放的驱动，它的行在立即结算时都已写入。
        """
        revoked = await self._recall.recall()
        if driving:
            self._recalled.update(revoked)
        await self._recall.settle(revoked)

    async def _cancel_suspended(self, reason: CancelReason) -> None:
        """没有执行者：收回在前，挂起的 Run 再直接迁移为 cancelled；调用方持 Session 闸门。

        要不要收回、空闲时要不要通知派生方由 ``StopPolicy`` 判定，这里只排先后：收回在迁移之前（见 :meth:`cancel`）；
        挂起的 Run 被停下时派生方的通知由 Run 落定点发（:meth:`_run_settled`），空闲时没有 Run 可落定，判定在
        收回之前做（收回之后它就了结了）、通知在收回之后发。
        """
        current = await asyncio.to_thread(self._sessions.require_current_run, self.session_id)
        suspended = self._phase(current) == "suspended"
        policy = await self._stop_policy()
        notify_deriver = not suspended and await asyncio.to_thread(policy.notifies_deriver_when_idle, reason)
        if policy.recalls_work(reason):
            await self._recall_work(driving=False)
        if notify_deriver:
            await self._report_stopped_idle(policy.session)
        if suspended:
            cancelled = await asyncio.to_thread(
                self._ledger.transition,
                current.id,
                RunTransition.CANCEL,
                end_reason=cancel_end_reason(reason),
            )
            if cancelled is not None:
                await self._run_settled(cancelled)

    async def _report_stopped_idle(self, session: SessionRecord) -> None:
        """空闲停止的派生方通知；失败只记录，与 Run 落定点的汇报一样不影响本 Session 的结局。"""
        try:
            await asyncio.to_thread(DerivedReport.deliver_user_stop, session, None)
        except Exception:
            log.exception(
                "derived_stop_notice_failed",
                extra={"msg": "空闲停止后通知派生方失败", "data": {"session_id": self.session_id}},
            )

    async def _expire_decisions(self, run: RunRecord) -> None:
        """Run 被停下或失败：仍在等用户回应的决定（提问）作废，并给模型留一条通知，随下一次驱动并入。

        被停下、失败的回合不会再往下走；留着卡片，之后的回答会开新 Run、落进新回合，被停下的 Run
        还会先读到「用户已停止」再读到回答（见 ``expire_decisions_after_run``）。用户停止标
        「已停止」，其余标「未作答」。通知经外部队列投、不开新 Run：恢复或下一条消息到来时模型才
        需要知道。

        正常完成不作废：模型的最终正文拦不住（见 ``model_node`` 关于结束信号的实测），提问挂着时
        被别的消息唤醒、说完话就完成是正常路径——它开口前已被提醒提问还在等（``drive_notices``
        的未了结事项），此时作废只会让卡片在用户没操作时消失。之后的回答开新 Run 接着干。
        """
        if run.status == RunStatus.COMPLETED.value:
            return
        cause: ExpiryCause = (
            "run_stopped"
            if run.end_reason == Constant.Run.RUN_END_REASON_USER_CANCELLED
            else "run_recalled"
            if run.end_reason == Constant.Run.RUN_END_REASON_PARENT_CANCELLED
            else "run_ended"
        )
        try:
            expired = await asyncio.to_thread(
                expire_decisions_after_run,
                self.session_id,
                UNANSWERED_REASON if cause == "run_ended" else RUN_STOPPED_REASON,
            )
            for call_id in expired:
                notice = expired_notice(call_id, cause)
                await asyncio.to_thread(self._queue.put, self.session_id, SessionMessage.of(notice))
        except Exception:
            log.exception(
                "decision_expiry_failed",
                extra={
                    "msg": "Run 落定后作废等用户回应的决定失败",
                    "data": {"session_id": self.session_id, "run_id": run.id},
                },
            )

    async def resume(self) -> None:
        """当前 Run 为 cancelled / failed 且没有执行者时，从 prepare_input 续跑同一个 Run。

        不经 loop（恢复时通常没有新消息、loop 正挂起），但同样在 Session 闸门内判定与启动：用户恰好
        同时发了消息时，两边不会各开一个执行。删除前的停止（``_stopping``）之后拒绝：恢复是唯一
        不经 loop 就能开出执行的入口，放行会在即将删除的 Session 上留下执行者。这个 Run 的最后一个回合
        已被撤回时拒绝：没有可续的回合，新输出会接在已撤回的回合上。

        异常:
            SessionCommandConflictError: ``RUN_NOT_RESUMABLE``。
            KeyError: Session 不存在。
        """
        async with self._space.async_operation():
            if self._stopping:
                raise SessionCommandConflictError("RUN_NOT_RESUMABLE", "Session 正在删除，不可恢复")
            current = await asyncio.to_thread(self._sessions.require_current_run, self.session_id)
            resumed = None
            if (
                current is not None
                and self._phase(current) == "idle"
                and not await asyncio.to_thread(
                    ContextStore().run_last_turn_withdrawn, self.session_id, current.id
                )
            ):
                resumed = await asyncio.to_thread(
                    self._ledger.transition, current.id, RunTransition.RESUME
                )
            if resumed is None:
                raise SessionCommandConflictError("RUN_NOT_RESUMABLE", "当前运行不可恢复")
            pending = await asyncio.to_thread(self._queue.pending_nowait, self.session_id)
            # 恢复清空结束原因：把迁移前的记录交给驱动，「用户已停止」据此推导。
            self._start(resumed, PendingMessages.of(pending).immediate(), preceding_run=current)

    async def phase(self) -> Phase:
        """读当前 Run 得出执行阶段；供闸门外的调用方（HTTP 命令）判断活动。

        异常:
            KeyError: Session 不存在。
        """
        current = await asyncio.to_thread(self._sessions.require_current_run, self.session_id)
        return self._phase(current)

    # ── 执行 ──────────────────────────────────────────────────────────────

    @property
    def driving(self) -> bool:
        """是否有执行者；同步判定，不读库（见 ``SessionExecution.driving``）。"""
        return self._execution.driving

    def _phase(self, current: RunRecord | None) -> Phase:
        """由当前 Run 与执行登记得出执行阶段：驱动、取消、恢复与闸门外判断共用这一处。

        有执行者即 ``driving``，不看 Run 状态——workflow 先写终态或挂起，执行者还要跑完 STOP Hook、
        收束工具调用才释放，这段时间另开执行会出现两个执行者。不存在「running 但没有执行者」：新 Run
        与执行登记在同一次 Session 闸门内完成（中间的投影不抛出，见 :meth:`_advance`），``RunDriver`` 返回前
        一定把 Run 落定为终态或挂起，重启时遗留的 running Run 先由 lifespan 收敛为 cancelled。
        """
        if self.driving:
            return "driving"
        if current is not None and current.status == RunStatus.SUSPENDED:
            return "suspended"
        return "idle"

    def _start(
            self,
            run: RunRecord,
            initial: list[SessionMessage],
            *,
            preceding_run: RunRecord | None,
    ) -> None:
        """把 Run 与它开始时投递的消息（``PendingMessages.immediate`` / ``for_new_run``）交给执行登记；
        调用方持 Session 闸门。

        ``preceding_run`` 是这次驱动之前 Session 的当前 Run（见 ``RuntimeContext.preceding_run``）。

        异常:
            ValueError: 该 Session 已有执行（调用方违约）。
        """
        self._execution.start(run, initial, preceding_run)
        if any(m.kind == "user_input" for m in initial):
            PendingTerminalApproval.supersede(self.session_id)


    async def _after_drive(self, run: RunRecord, reason: CancelReason | None) -> None:
        """执行已释放（``SessionExecution`` 的回调）：Run 落定为终态时汇报给派生方，再按落定状态与取消原因
        接续剩余消息，最后唤醒等待方。

        ``reason`` 是收尾时取走的取消原因（没收到取消为 ``None``）。取消在最后一个检查点之后才到时
        Run 可能已挂起或完成：挂起的直接迁移为 cancelled；收到取消时不接续剩余消息，停止之后才到的
        消息由 loop 在本执行结束后判定。删除前停止（``_stopping``）不接续。接续失败只记录。
        """
        recalled, self._recalled = self._recalled, {}
        if self._stopping:
            return
        # 收回时这次驱动还没写完的后台占位，现在都已写入（见 :meth:`_recall_work`）。
        await self._recall.settle(recalled)
        try:
            settled = await asyncio.to_thread(self._ledger.get_run, run.id)
            if reason is not None and settled.status == RunStatus.SUSPENDED.value:
                settled = await asyncio.to_thread(
                    self._ledger.transition,
                    run.id,
                    RunTransition.CANCEL,
                    end_reason=cancel_end_reason(reason),
                ) or settled
            await self._run_settled(settled)
            if reason is None and settled.status in CONTINUE_AFTER_STATUSES:
                pending = await asyncio.to_thread(self._queue.pending_nowait, self.session_id)
                if pending:
                    # 剩余消息都没被这个 Run 消费：当作新到达的消息再判定一次。
                    await self._advance(pending)
                    return
        except Exception:
            log.exception(
                "session_actor_settle_failed",
                extra={
                    "msg": "Run 落定后接续剩余消息失败",
                    "data": {"session_id": self.session_id, "run_id": run.id},
                },
            )

    async def _run_settled(self, run: RunRecord) -> None:
        """Run 的唯一落定点（挂起不算）：被停下或失败时先收尾它留下的、等用户回应的决定，记下有新结果
        没看（规则在 ``SessionService.record_run_result``），再交给派生汇报（规则都在 ``reporting``），
        最后按队列里没来得及并入的后台结论结算卡片（规则在 ``settle_queued_results``）。

        两条落定路径（执行释放、挂起 Run 被取消）都经这里；各步各自失败只记录，不影响本 Session
        的结局与接续。
        """
        if run.status not in TERMINAL_RUN_STATUSES:
            return
        await self._expire_decisions(run)
        try:
            await asyncio.to_thread(self._sessions.record_run_result, run)
        except Exception:
            log.exception(
                "run_result_unread_failed",
                extra={
                    "msg": "Run 落定后记下未读结果失败",
                    "data": {"session_id": self.session_id, "run_id": run.id},
                },
            )
        try:
            await asyncio.to_thread(DerivedReport.deliver_settled, run)
        except Exception:
            log.exception(
                "derived_report_failed",
                extra={
                    "msg": "Run 落定后向派生方汇报失败",
                    "data": {"session_id": self.session_id, "run_id": run.id},
                },
            )
        # 这个 Run 没来得及并入的后台结论：卡片按结论结算，不停在「收尾中」。放在最后，不推迟汇报。
        try:
            await asyncio.to_thread(settle_queued_results, self.session_id)
        except Exception:
            log.exception(
                "queued_results_settle_failed",
                extra={
                    "msg": "Run 落定后按队列里的结论结算卡片失败；卡片等之后并入时结算",
                    "data": {"session_id": self.session_id, "run_id": run.id},
                },
            )
