"""派生汇报：派生 Session 的 Run 落定时，把结论交给发起方——多 Agent 编排的回程。

委派是编排关系，不是「还没跑完的工具调用」：派生工具当场完成，之后的进展属于派生 Session 自己。提议开出的
会话（``start_session``）归用户，但同样把结论汇报给提议方。它的每个 Run 落定（完成、失败、被用户停止）都汇报
一次，按 Session 关联、不按调用关联：
父 Agent 连发几条消息并进同一个 Run 时只汇报一次；之后被唤醒（后台命令结束、孙 Session 汇报、父 Agent
追加消息）再落定时再汇报。挂起不算落定：子 Agent 用 ``wait_messages`` 等下游时不会提前汇报；忘了等就停下时，
它先被提醒一次（``finish_reminder``）。下游还有工作时的汇报是中间结果（「没了结」的口径在 ``outstanding_work``）。

汇报对象只看创建关系（``SessionRecord.report_to()``：派生方，或开出它的那次提议的发起方），不看「是谁开启了
这个 Run」：汇报本身是一条 Agent 消息，会开启发起方的 Run，若按发送方回报，双方会互相回报停不下来；创建
关系只朝上走，天然收敛。用户手动 fork 两者都没有，不汇报。

不汇报的情形：
- Run 由用户输入开启（用户在工作台或侧栏直接和它对话）：那是用户与它之间的事；
- 上游收回，两种情形各管一半：
  - Run 被上游停下（``parent_cancelled``）：连「被停止」的通知也不留，发起方要的就是它停；
  - Run 在收回截止（``SessionExtra.recalled_through_run_id``）之内：收回只发停止请求，赶不上已写完成、
    还在收尾或汇报还没入队的 Run，截止在收回发起时同步记下（连同整棵派生子树），汇报入队时在同一写
    事务里判定，与撤回删除已入队汇报的写事务由 SQLite 写锁排定先后；
- 删除、重启、进程关闭：这些路径不经 actor 的落定点。
派生 Session 被用户停止时不交结论（停止连同它的下游一起收回，规则见 ``stop_policy``），
只给派生方留一条 Session 级通知（:meth:`DerivedReport.for_user_stop`：Run 被停下落定时；停止时它空闲、但名下还有
没了结的工作时也算——没有 Run 可落定，不在这里补，派生方就一直等不到）。提议开出的会话归用户，停了也
不通知：提议方没有在等它。委派子 Agent 不能单独删除、只随派生方删除
（``SessionService.delete_session_tree``），删除因此不需要通知。
通知唤醒发起方挂起的 Run（它若正在 ``wait_messages`` 上等，没有这条通知就一直挂着）；发起方空闲时，
侧栏会话不开新 Run（用户刚停掉的工作，不该让 Agent 自己动起来），委派子会话开 Run 收尾、再交一份最终汇报
（通知的唤醒范围 ``owed``，见 ``WakeScope``）。

调用方是 ``SessionActor`` 的 Run 落定点与空闲停止，在工作线程里调用；它只决定时机，规则都在这里。
"""

from __future__ import annotations

from dataclasses import dataclass

from sqlalchemy.orm import Session as DbSession

from app.config.constant import Constant
from app.config.logging.logger import log
from app.core.orchestration.outstanding_work import OutstandingWork
from app.core.workflow.message_queue.session_message import (
    AgentMessageBody,
    NoticeBody,
    RunLaunch,
    SessionMessage,
)
from app.models.message_context.conversation_input import AgentReport, MessageSource
from app.models.run.run_opener import RunOpener
from app.models.run.run_record import RunRecord
from app.models.run.run_status import RunStatus
from app.models.session.session_record import SessionRecord
from app.service import depends as service_depends
from app.storage.store_engines import main_db_factory
from app.storage.write_transaction import begin_immediate


@dataclass(frozen=True)
class DerivedReport:
    """一条要投给派生方的汇报或停止通知：投给谁（``deriver_id``）、什么消息、报的是哪个 Run（``settled``，
    空闲停止时为 ``None``）、日志字段。

    「要不要汇报、报什么」由两个命名构造器回答（不该汇报时返回 ``None``），「怎么投递」由 :meth:`deliver`
    回答。构造与投递都读写库，调用方在工作线程里调用（:meth:`deliver_settled` / :meth:`deliver_user_stop`）。
    """

    deriver_id: int
    message: SessionMessage
    settled: RunRecord | None
    log_data: dict[str, object]

    @classmethod
    def deliver_settled(cls, run: RunRecord) -> None:
        """Run 落定点的入口：按 :meth:`for_settled_run` 判定，该汇报时投递。"""
        report = cls.for_settled_run(run)
        if report is not None:
            report.deliver()

    @classmethod
    def deliver_user_stop(cls, session: SessionRecord, run: RunRecord | None) -> None:
        """空闲停止的入口：按 :meth:`for_user_stop` 判定，该通知时投递。"""
        report = cls.for_user_stop(session, run)
        if report is not None:
            report.deliver()

    @classmethod
    def for_settled_run(cls, run: RunRecord) -> DerivedReport | None:
        """``run`` 已落定为终态：按规则给出向派生方的汇报或停止通知；不该汇报时为 ``None``。

        派生方没有可沿用的发起配置时记 warning 后放弃（``None``）。派生方已被删除（fork 不随来源删除）时
        在投递时放弃。其余异常上浮给调用方记录：汇报失败不改变子 Session 自己的结局。
        """
        sessions = service_depends.get_session_service()
        session = sessions.get_session(run.session_id)
        target_id = session.report_to()
        if (
            target_id is None
            or run.end_reason == Constant.Run.RUN_END_REASON_PARENT_CANCELLED
            or run.opened_by is RunOpener.USER
        ):
            return None
        if run.status == RunStatus.CANCELLED.value:
            return cls.for_user_stop(session, run)
        intermediate = OutstandingWork.exists(session.id)
        report = AgentReport(
            status="completed" if run.status == RunStatus.COMPLETED.value else "failed",
            intermediate=intermediate,
            still_running=tuple(OutstandingWork.of(session.id).labels) if intermediate else (),
        )
        data: dict[str, object] = {"session_id": session.id, "run_id": run.id, "status": run.status}
        # 以发起方当前 Run 的配置投递：汇报开出的新 Run 是发起方自己的，配置沿用它的。
        launch = RunLaunch.from_run(sessions.require_current_run(target_id))
        if launch is None:
            # 发起方总是先有 Run 才能派生；没有可沿用的配置说明它的记录残缺，交不出可开 Run 的消息。
            log.warning(
                "derived_report_dropped_no_launch",
                extra={
                    "msg": "发起方没有可沿用的发起配置，汇报放弃",
                    "data": {"deriver_id": target_id, **data},
                },
            )
            return None
        source = MessageSource(session_id=session.id, name=session.title, report=report)
        message = SessionMessage.of(
            AgentMessageBody(text=cls._report_text(run), source=source, launch=launch)
        )
        return cls(deriver_id=target_id, message=message, settled=run, log_data=data)

    @classmethod
    def for_user_stop(cls, session: SessionRecord, run: RunRecord | None) -> DerivedReport | None:
        """``session`` 被用户停止：给派生方的停止通知；不是委派会话（没有派生方）时为 ``None``。

        两个时机，规则同一条：
        - ``run`` 给出：它的 Run 被用户停下、落定为 cancelled（:meth:`for_settled_run`），它在收回截止之内时
          投递放弃；
        - ``run`` 为 ``None``：停止时它空闲，没有 Run 可落定，停止只收回了它名下还在跑的工作（或还没开始的任务）。
          调用方（``SessionActor`` 的空闲停止）只在停止那一刻它还没了结时调用——什么都不剩时停止不改变任何事，
          通知只会把派生方白叫醒。
        """
        deriver_id = session.deriver_session_id
        if deriver_id is None:
            return None
        message = cls._stopped_notice(
            f"session {session.id} ({session.title}), which you derived,",
            "this run" if run is not None else "the work still running under it",
            deriving_call_id=session.extra.deriving_call_id,
        )
        data: dict[str, object] = {
            "session_id": session.id,
            "run_id": None if run is None else run.id,
        }
        return cls(deriver_id=deriver_id, message=message, settled=run, log_data=data)

    def deliver(self) -> None:
        """投进发起方的外部队列；``settled`` 在收回截止之内时放弃。

        截止判定与入队在同一个 ``BEGIN IMMEDIATE`` 事务里：判定之后、入队之前提交的收回截止，会让迟到的
        汇报漏过撤回（撤回删的只是它提交那一刻队列里已有的汇报）。
        """
        from app.session_runtime.session_runtime_space_registry import session_runtime_spaces

        try:
            with begin_immediate(main_db_factory()) as db:
                if self.settled is not None and self._recalled(self.settled, db):
                    log.info(
                        "derived_report_dropped_recalled",
                        extra={
                            "msg": "派生方已收回这个 Run，汇报放弃",
                            "data": {
                                "deriver_id": self.deriver_id,
                                "kind": self.message.kind,
                                **self.log_data,
                            },
                        },
                    )
                    return
                session_runtime_spaces.enqueue(self.deriver_id, self.message, db=db)
        except KeyError:
            log.info(
                "derived_report_dropped_deriver_missing",
                extra={
                    "msg": "发起方已删除，汇报放弃",
                    "data": {"deriver_id": self.deriver_id, **self.log_data},
                },
            )
            return
        log.info(
            "derived_report_delivered",
            extra={
                "msg": "已向发起方汇报",
                "data": {"deriver_id": self.deriver_id, "kind": self.message.kind, **self.log_data},
            },
        )

    @staticmethod
    def _recalled(run: RunRecord, db: DbSession) -> bool:
        through = service_depends.get_session_crud().recalled_through(run.session_id, db)
        return through is not None and run.id <= through

    @staticmethod
    def _stopped_notice(
        subject: str, unreported: str, *, deriving_call_id: str | None
    ) -> SessionMessage:
        """派生 Session 被用户停止的通知；所指调用是派生它的那次调用：撤回那一回合时通知随之作废。

        要不要为它开新 Run 由通知种类的唤醒范围（``owed``）在接收方推进时判定：接收方是委派子会话时开 Run 收尾，
        侧栏会话只唤醒挂起的 Run。
        """
        content = (
            f"The user stopped {subject} before it finished, along with the background commands and "
            f"sessions it started. It will not report {unreported}; do not restart that work unless the "
            "user asks."
        )
        return SessionMessage.of(
            NoticeBody(
                content=content,
                notice_kind="derived_session_stopped",
                tool_call_ids=[] if deriving_call_id is None else [deriving_call_id],
            )
        )

    @staticmethod
    def _report_text(run: RunRecord) -> str:
        """汇报正文：完成时是它的最终回复，失败时是失败原因（受控文案）。"""
        if run.status == RunStatus.COMPLETED.value:
            return run.final_output or "(finished without a final reply)"
        error = run.error
        return f"The run failed: {error['message']}" if error else "The run failed."
