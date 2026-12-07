"""收回一个 Session 交出去的工作：撤销后台工作、收回它派生的 Session，以及派生投递与收回的对账。"""

from __future__ import annotations

import asyncio
from typing import cast

from app.common.config.logging.logger import log
from app.core.tool.background_commands import background_commands
from app.core.tool.placeholder_settlement import RUN_STOPPED_REASON, cancel_placeholders
from app.core.workflow.cancel.run_cancellation_registry import cancellation_registry
from app.core.workflow.message_queue.message_bodies.agent_message import AgentMessageBody
from app.core.workflow.message_queue.message_bodies.user_input import UserInputBody
from app.core.workflow.message_queue.session_message import SessionMessage
from app.service import depends as service_depends
from app.storage.store_engines import main_db_factory


class SessionRecall:
    """上游以 ``parent`` 原因停止一个 Session 时，它交出去的工作与派生方交来还没开始的工作一并收回；由该
    Session 的 ``SessionActor`` 持有。

    停止分两种语义：用户停止（``user``）只打断当前驱动，后台工作与子 Session 照常运行，结论到达时照常唤醒
    或开新 Run；上游停止（``parent``：撤销委派、撤回回合、收回向下传播）收回这个 Session 的一切，本类就是
    「收回」那一半。是否收回、何时收回归 actor：有执行者时在打信号之后，挂起的 Run 在迁移之前，空闲时
    直接收回。删除不经这里：删除先停下整棵派生子树，后台工作在删除提交后撤销。

    撤销与结算是两步：撤销后台工作返回被撤销的调用，卡片结算由 actor 决定时机（见 :meth:`settle`）。
    本类不持进程内状态，只读写各下游的事实源（后台结果登记表、派生 Session）。
    """

    def __init__(self, session_id: int) -> None:
        self.session_id = session_id

    def hand_over_assignment(self, derived_id: int, assignment: SessionMessage) -> bool:
        """本会话把任务说明投给刚派生出的 Session；本会话正被收回时一并收回它，返回 ``False``（调用方按取消收尾）。

        派生出的 Session 不能躲过收回。收回先打 ``parent`` 信号、再列派生 Session（``SessionActor._cancel``）；
        这里先提交建会话与投递、再看信号，两边的先后因此只有两种：这里看到信号，就自己收回；没看到，信号晚于
        这里的提交，收回列得到它。信号查在派生之前挡不住：查过之后、建出之前被收回，列表里还没有它，它会照常
        跑完、向已收回的发起方汇报。工作线程里调用（收回要写库）。
        """
        from app.session_runtime.session_runtime_space_registry import session_runtime_spaces

        session_runtime_spaces.enqueue(derived_id, assignment)
        if cancellation_registry.reason(self.session_id) != "parent":
            return True
        session_runtime_spaces.get_or_create(derived_id).actor.request_recall()
        return False

    async def recall(self) -> dict[str, dict[str, object] | None]:
        """作废派生方交来还没并入的消息、撤销全部后台工作、以 ``parent`` 原因收回派生 Session；不抛异常。

        返回被撤销的后台调用及其卡片终态展示，交给 :meth:`settle`；本方法不结算卡片。

        派生 Session 按派生关系找（``list_derived_sessions``；fork 不在派生子树里）。经各自的
        ``request_recall`` 收回（它们已交到本会话队列里的汇报随收回截止一并作废，见
        :meth:`mark_cutoff`），再经各自的 actor 走到这里，逐层向下。调用方是取消入口，各步失败只记录。
        """
        try:
            await asyncio.to_thread(self._drop_deriver_messages)
        except Exception:
            log.exception(
                "session_recall_inputs_failed",
                extra={"msg": "作废派生方交来的消息失败", "data": {"session_id": self.session_id}},
            )
        revoked = await asyncio.to_thread(background_commands().recall_session, self.session_id)
        try:
            await asyncio.to_thread(self._recall_derived)
        except Exception:
            log.exception(
                "session_recall_derived_failed",
                extra={"msg": "收回派生 Session 失败", "data": {"session_id": self.session_id}},
            )
        return revoked

    def mark_cutoff(self) -> None:
        """派生方收回这个 Session：它与它整棵派生子树此刻的当前 Run 及更早的，都不再汇报
        （见 ``SessionExtra.recalled_through_run_id``），截止之前已交到各自派生方队列里的汇报同一事务作废。

        两处写各挡一个窗口，缺一不可：发起时写整棵子树，挡住收回逐层传下去之前下级落定的汇报（否则中间层据此
        开出截止之后的 Run 又向上汇报）；收回传到每一层时再写一次，补上发起之后才派生出的下级。

        汇报与截止同一笔写事务：汇报入队时在自己的写事务里判定截止（``reporting``），两笔由 SQLite 写锁
        排定先后，截止之前入队的在这里删掉、之后的被截止挡住，迟到的汇报两头都漏不掉。收回的四个入口（撤回回合、
        ``session_stop``、收回逐层向下、派生工具的投递对账）都经 ``SessionActor.request_recall`` 走到这里，不各自
        清队列。中间汇报不开新 Run，留在队列里会等派生方下次推进时把一份已经作废的工作读给模型。

        写库，在工作线程里调用。

        异常:
            KeyError: Session 不存在。
            ValueError: Session 不是 Agent 派生的，没有派生方能收回它。
        """
        sessions = service_depends.get_session_crud()
        root = sessions.get(self.session_id)
        if root.deriver_session_id is None:
            raise ValueError(f"{root.session_type} session {self.session_id} has no deriver to recall it")
        reports_to: dict[int, set[int]] = {root.deriver_session_id: {self.session_id}}
        for derived in sessions.list_derivation_tree(self.session_id):
            reports_to.setdefault(cast(int, derived.deriver_session_id), set()).add(derived.id)
        subtree = set().union(*reports_to.values())
        queue = service_depends.get_session_message_queue()
        with main_db_factory().begin() as db:
            sessions.mark_recalled(subtree, db)
            for deriver_id, sources in reports_to.items():
                voided = frozenset(sources)
                dropped = queue.withdraw_matching(
                    db,
                    deriver_id,
                    lambda message, voided=voided: isinstance(message.body, AgentMessageBody)
                    and message.body.reported_by(voided),
                )
                if dropped:
                    log.info(
                        "recalled_reports_dropped",
                        extra={
                            "msg": "收回时作废被收回会话已交来的汇报",
                            "data": {
                                "session_id": deriver_id,
                                "recalled_session_ids": sorted(voided),
                                "message_ids": [message.id for message in dropped],
                            },
                        },
                    )

    def _drop_deriver_messages(self) -> None:
        """委派方交来、还没并入的工作作废：不然收回发生在它开出 Run 之前（委派刚投完任务说明），或停下的 Run
        之后，它会在截止之后开出 Run、照常汇报。收回之后派生方再交来的照常处理。

        不碰驱动的 mailbox 副本：被停下的驱动若在这之后并入，``ack`` 只写实际删到的行，副本自然跳过。
        """
        with main_db_factory().begin() as db:
            dropped = service_depends.get_session_message_queue().withdraw_matching(
                db, self.session_id, self._from_deriver
            )
        if dropped:
            log.info(
                "session_recall_inputs_dropped",
                extra={
                    "msg": "收回时作废委派方交来还没并入的工作",
                    "data": {"session_id": self.session_id, "message_ids": [message.id for message in dropped]},
                },
            )

    @staticmethod
    def _from_deriver(message: SessionMessage) -> bool:
        """委派方交给子 Agent 的工作：来源是 ``delegated`` 的用户输入（任务说明与追加）。"""
        body = message.body
        return isinstance(body, UserInputBody) and body.origin is not None and body.origin.relation == "delegated"

    def _recall_derived(self) -> None:
        """收回全部派生 Session；记收回截止要写库，在工作线程里调用。

        逐个收回、各自失败只记录：一个派生 Session 被并发删除或写库超时，不能让它后面的兄弟逃过收回。
        """
        from app.session_runtime.session_runtime_space_registry import session_runtime_spaces

        for session in service_depends.get_session_service().list_derived_sessions(self.session_id):
            try:
                session_runtime_spaces.get_or_create(session.id).actor.request_recall()
            except Exception:
                log.exception(
                    "session_recall_derived_failed",
                    extra={
                        "msg": "收回一个派生 Session 失败，继续收回其余的",
                        "data": {"session_id": self.session_id, "derived_session_id": session.id},
                    },
                )

    async def settle(self, revoked: dict[str, dict[str, object] | None]) -> None:
        """把被撤销的后台卡片推到 ``cancelled``（只改仍 ``pending`` 的占位，可重复调用）；不抛异常。

        占位行由 observe 在整批工具结束后写入，收回时同一批的行可能还没写，所以 actor 在驱动释放后会再
        调一次。占位只是卡片展示状态，结算写库失败可以接受——残留的 ``pending`` 占位由重启收尾推到
        「已中断」。前台条目没有占位行，工具线程会自己以取消结果收尾。
        """
        if not revoked:
            return
        try:
            await asyncio.to_thread(
                cancel_placeholders, self.session_id, revoked, RUN_STOPPED_REASON, displays=revoked,
            )
        except Exception:
            log.exception(
                "background_placeholder_settle_failed",
                extra={
                    "msg": "收回时结算后台占位失败，占位留待重启收尾",
                    "data": {"session_id": self.session_id, "tool_call_ids": list(revoked)},
                },
            )
