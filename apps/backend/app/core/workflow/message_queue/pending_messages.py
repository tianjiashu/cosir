"""外部队列读出的一批待处理消息，以及「从中取哪些、选哪一条」的规则。

能交接新 Run 的输入（``LAUNCH_INPUT_BODIES``：用户输入与 Agent 消息）都携带发起配置。一个新 Run
只由**一条**这样的输入开启（见 :meth:`PendingMessages.next_input`），有用户亲手打的输入时总由它开启；用户亲手打的
输入因此一个 Run 一条依次处理，各用各自发送时的配置；主人交代的工作（带来源的用户输入）、Agent 消息与其余种类的
消息不受此限，新 Run 照常全部接收。
用户输入按 ``delivery`` 分两条通道：``immediate`` 是「现在就处理」（默认发送：空闲开新 Run、运行中插话；
排队消息被点了立即发送），``next_run`` 是排队（活动 Run 期间用户要求加入队列）；Agent 消息一律
``immediate``。纯规则，不读写数据库。
"""

from __future__ import annotations

from collections.abc import Iterable
from dataclasses import dataclass
from typing import cast

from app.core.workflow.message_queue.session_message import (
    LAUNCH_INPUT_BODIES,
    AgentMessageBody,
    LaunchInputBody,
    SessionMessage,
)
from app.models.run.run_opener import PRINCIPAL_OPENERS, RunOpener


@dataclass(frozen=True)
class PendingMessages:
    """按入队顺序的一批未确认消息（``SessionMessageQueue.pending`` 读出的那份）。"""

    messages: tuple[SessionMessage, ...]

    @classmethod
    def of(cls, messages: Iterable[SessionMessage]) -> PendingMessages:
        return cls(tuple(messages))

    def immediate(self) -> list[SessionMessage]:
        """当前驱动现在就该并入的：唤醒 / 续跑与运行中只投递这些，``next_run`` 留给下一个 Run。"""
        return [message for message in self.messages if message.delivery == "immediate"]

    def next_input(
        self, available: frozenset[str], *, principal_only: bool = False
    ) -> SessionMessage | None:
        """新 Run 要消费的那条输入：在模型仍在 ``available`` 里的输入中，有用户亲手打的就只在它们里挑，没有才
        轮到主人交代的工作与 Agent 消息；挑时先取最早的 ``immediate``，没有再取最早的 ``next_run``。

        用户亲手打的优先：其余输入不论谁开头都会随新 Run 一并收下（:meth:`for_new_run`），开头让给先到的汇报，
        用户这句话反而要等下一个 Run——用户开口时，汇报与这句话应在同一个 Run 里处理。

        ``principal_only`` 时只在主人的输入里挑（自动续跑额度用完时，见 ``AutoRunBudget``）：扣下的汇报排在
        前面，不能挡住主人这次开口。

        ``immediate`` 优先：取消后队列里留着旧的排队消息时，用户新发送（或点了立即发送）的那条先跑，
        旧排队消息等它完成后再依次接续。模型已被删的输入（见 :meth:`stranded`）不参与挑选：它开不了
        Run，挑中它就会挡住之后每一条能开的输入；它留在队列里，等模型回来或用户编辑、删除。
        """
        inputs = [
            message
            for message in self._inputs()
            if self._launch_model(message) in available
            and (not principal_only or self.from_principal(message))
        ]
        inputs = [message for message in inputs if message.from_user] or inputs
        return next(
            (message for message in inputs if message.delivery == "immediate"),
            inputs[0] if inputs else None,
        )

    def stranded(self, available: frozenset[str]) -> list[SessionMessage]:
        """模型已不在 ``available`` 里、因而开不了 Run 的输入。"""
        return [message for message in self._inputs() if self._launch_model(message) not in available]

    def for_new_run(self, selected: SessionMessage | None) -> list[SessionMessage]:
        """新 Run 开始时投递的消息：其余种类的全部消息、判定时选出的那一条输入（见 :meth:`next_input`），以及
        全部不是用户亲手打的输入（主人交代的工作、Agent 消息）；其余用户亲手打的输入留在队列里等后续 Run。
        唤醒 / 续跑只接收 :meth:`immediate`。

        不是用户亲手打的输入不受「一个 Run 一条」所限：它们一律 ``immediate``，发起配置只在交接新 Run 时有用——
        一并收下就和它们在 Run 开始后一刻到达一样。否则同时到达的 K 条汇报会依次开出 K 个 Run、委派方连发的 K 句
        追加会让子 Agent 跑 K 次、汇报 K 次。
        """
        return [
            message
            for message in self.messages
            if not isinstance(message.body, LAUNCH_INPUT_BODIES)
            or message is selected
            or not message.from_user
        ]

    @classmethod
    def from_principal(cls, message: SessionMessage) -> bool:
        """是不是主人交来的输入（用户亲手打的，或委派方交给子 Agent 的工作）；非输入的消息都不是。"""
        return isinstance(message.body, LAUNCH_INPUT_BODIES) and cls.opener(message) in PRINCIPAL_OPENERS

    @staticmethod
    def opener(selected: SessionMessage | None) -> RunOpener:
        """这条输入（``LAUNCH_INPUT_BODIES``）开出的 Run 记为谁开的（``RunOpener``）；``None`` 是没有输入开头的续跑。"""
        if selected is None:
            return RunOpener.CONTINUATION
        body = cast(LaunchInputBody, selected.body)
        if isinstance(body, AgentMessageBody):
            return RunOpener.AGENT
        if body.origin is None:
            return RunOpener.USER
        # 委派方是子 Agent 的主人；提议方不是子会话的主人（子会话归用户），它的任务说明开出的 Run 计入额度。
        return RunOpener.DERIVER if body.origin.relation == "delegated" else RunOpener.AGENT

    def _inputs(self) -> list[SessionMessage]:
        return [message for message in self.messages if isinstance(message.body, LAUNCH_INPUT_BODIES)]

    @staticmethod
    def _launch_model(message: SessionMessage) -> str:
        return cast(LaunchInputBody, message.body).launch.model_config_id
