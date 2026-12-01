"""自动续跑额度：会话自主人上次开口以来，还能不能凭别的消息自己开出新 Run。

为什么要它：开新 Run 原本只看「这类消息能不能开 Run」，不看谁发来的。两个会话互相 ``session_send``、父会话
收到汇报又回发给子会话、下级每落定一次就把上级拉起来一次，都能在没有用户的情况下一直跑下去；用户停止
之后，后台结论与汇报还会把会话重新拉起来。对照 Claude Code：连续自动续跑多次、期间用户没说话，或上一回合被
停止、失败了，消息就留着，等用户下一回合一并交给它。

规则（只在空闲时开新 Run 处生效，见 ``Action.decide``）：

- 主人（``PRINCIPAL_OPENERS``：侧栏会话是用户，委派子会话是派生方）的消息随时能开 Run，额度随之重置；
- 其余开出的 Run（汇报、旁人的消息、后台结论续跑）是自动 Run，从最近一个主人开出的 Run 之后连续至多
  ``LIMIT`` 个；
- 最近一个 Run 被停止（用户停止或上游收回）或失败时额度为 0：只有主人能让它再动。

为什么一定收敛：主人的消息在派生树上只往下走，不经用户的循环至少有一条往上或往旁边的边（汇报、发给
同级），这条边开出的 Run 计入接收方的额度。唤醒挂起的 Run 不经这里，由单个 Run 的步数上限兜住。

额度用完时消息不丢：留在外部队列里，主人下次开口时随新 Run 一并并入（``PendingMessages.for_new_run``）。

「这个会话之后会不会自己再跑」也只由这里回答（:meth:`read` / :meth:`read_many`）：调度按它开不开 Run，派生树上
「还会不会再汇报」（``OutstandingWork``）、汇报的三态结局（``reporting``）与给模型的说明都问它，不各自推断。
额度只在开新 Run 时变化，而委派子会话的每个 Run 落定都会汇报，所以落定那一刻读到的就是之后调度真正的判定：
不能自己继续时它交出「已暂停」，由派生方决定让它继续（主人的消息重置额度）还是收回。
"""

from __future__ import annotations

from collections.abc import Sequence
from dataclasses import dataclass
from typing import ClassVar

from app.models.run.run_opener import PRINCIPAL_OPENERS
from app.models.run.run_record import RunRecord
from app.models.run.run_status import RunStatus
from app.service import depends as service_depends


@dataclass(frozen=True)
class AutoRunBudget:
    """由最近的 Run 推出的额度；``exhausted`` 时只有主人的消息能开新 Run。"""

    # 连续自动 Run 的上限：够一次并行委派逐个交回，又不至于让一场来回对话烧下去。
    LIMIT: ClassVar[int] = 8

    exhausted: bool

    @classmethod
    def of(cls, latest: Sequence[RunRecord]) -> AutoRunBudget:
        """``latest`` 是最近的至多 ``LIMIT`` 个 Run，新的在前（``RunLedger.latest_runs``）。"""
        if latest and latest[0].status in (RunStatus.CANCELLED.value, RunStatus.FAILED.value):
            return cls(exhausted=True)
        streak = 0
        for run in latest:
            if run.opened_by in PRINCIPAL_OPENERS:
                break
            streak += 1
        return cls(exhausted=streak >= cls.LIMIT)

    @property
    def resumes(self) -> bool:
        """后台结论、下级汇报这类非主人的消息到达时，它会不会自己开 Run 接着做。"""
        return not self.exhausted

    @classmethod
    def read(cls, session_id: int) -> AutoRunBudget:
        """读库算出这个会话此刻的额度；同步读库，调用方在工作线程里调用。"""
        return cls.of(service_depends.get_run_ledger().latest_runs(session_id, cls.LIMIT))

    @classmethod
    def read_many(cls, session_ids: list[int]) -> dict[int, AutoRunBudget]:
        """一次查询算出一组会话各自的额度（看板求整棵派生树）；同步读库。"""
        runs = service_depends.get_run_ledger().latest_runs_of(session_ids, cls.LIMIT)
        return {session_id: cls.of(latest) for session_id, latest in runs.items()}
