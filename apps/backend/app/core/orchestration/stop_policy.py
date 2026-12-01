"""停止规则：一个 Session 被停下时，它交出去的工作与它的派生方怎么处理。

只回答「要不要」，时机归 ``SessionActor``（有执行者时先打信号再收回、挂起的 Run 先收回再迁移、空闲时先判再收回）。
停止分两种语义，原因见 ``CancelReason``：

- 上游停止（``parent``：撤销委派、撤回回合、收回逐层向下）：上游不再需要它的任何结果，总要收回它交出去的一切；
  不汇报、也不留通知（``reporting``）。
- 用户停止（``user``）：只打断当前驱动。侧栏会话停了用户还能接着说，后台工作与派生会话照常跑完、结论扣着；
  委派子会话例外——用户不能在里面接着说话，派生方又会被告知「别重启」，它底下的工作再跑下去结论就没人接收，
  所以连同下游一起收回，并让派生方知道（Run 被停下落定时由落定点通知；停止时它空闲、没有 Run 可落定，由
  :meth:`StopPolicy.notifies_deriver_when_idle` 判定后在停止处通知）。

「欠派生方一份汇报」也是这里的事实：委派子会话交差只靠汇报，用户停掉它交出去的某项工作时，它空闲也要开 Run
收尾（唤醒范围 ``owed``，由推进判定读 :attr:`StopPolicy.owes_report`）。

让位（``yielded``：子 Agent 的批准在别的会话页上被用户输入取代）不经这里：只停那一次驱动，什么也不收回。
"""

from __future__ import annotations

from dataclasses import dataclass

from app.core.orchestration.outstanding_work import OutstandingWork
from app.core.workflow.cancel.run_cancellation_registry import CancelReason
from app.models.session.session_record import SessionRecord


@dataclass(frozen=True)
class StopPolicy:
    """一个 Session 的停止规则。只读它的派生关系（创建后不变），actor 读一次后复用。"""

    session: SessionRecord

    @property
    def owes_report(self) -> bool:
        """它欠派生方一份汇报：是派生出的 Session（有派生方）。"""
        return self.session.deriver_session_id is not None

    def recalls_work(self, reason: CancelReason) -> bool:
        """这次停止要不要连带收回它交出去的工作：上游停止总要；用户停止只对欠派生方汇报的 Session 要。"""
        return reason == "parent" or self.owes_report

    def notifies_deriver_when_idle(self, reason: CancelReason) -> bool:
        """空闲时被用户停止，要不要直接通知派生方：它停下的那一刻名下还有没了结的工作（下级在跑、任务说明还没
        开始），收回之后它就不会再汇报，在 ``wait_messages`` 上等它的派生方只能靠这条通知醒来。

        必须在收回之前问：收回之后它就了结了。同步读库，在工作线程里调用。
        """
        return reason == "user" and self.owes_report and OutstandingWork.session_open(self.session.id)
