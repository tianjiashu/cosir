"""一个 Session 交出去、还没了结的工作：「没了结」的唯一口径。

读它的地方必须同一个口径，否则一处说「还在等」、另一处说「没有可等的」：派生汇报的「中间结果」与点名、
``session_stop`` 判断空闲会话还有没有可收回的、``wait_messages`` 能不能挂起、驱动开始时的未完成事项通知、
委派子会话停下时的提醒、``session_read`` 的「在等什么 / 还会不会再汇报」、删除时该通知谁。

交出去的工作有两类：自己的后台命令（经端口 ``background_commands`` 问终端工具层），与派生 Session。派生
Session 没了结是逐层判定的：它自己的 Run 在活动；或刚建好、任务说明还在队列里等第一个 Run；或它自己答完了、
它的下游（后台命令或再下一层派生 Session）还在跑。最后一种之所以算——它之后一定还会再汇报：下游的结论会让
它再跑一次；下游被用户停掉时，停止通知同样会让委派子会话开 Run 收尾（``reporting``）。所以等它不会
一直挂着。提议开出的会话（``start_session``）不是派生：它归用户，不算提议方交出去的工作。

同一条规则两个求值方向：逐个自上而下（:meth:`OutstandingWork.session_open`，汇报、等待、停止这些一次只问一个会话的
地方用），整棵派生树自下而上批量（:meth:`OutstandingWork.open_in`，看板一次要答整棵树）。两者都由「自己有信号
（Run 在活动、有后台命令、队列会让它再推进）或有没了结的派生会话」推出，信号只在 :meth:`OutstandingWork._signals`
一处定义。

只读事实（派生关系、当前 Run、队列、后台命令登记），不持有状态；同步读库，调用方在工作线程里调用。
"""

from __future__ import annotations

from collections.abc import Sequence
from dataclasses import dataclass

from app.core.tool.background_commands import background_commands
from app.core.workflow.message_queue.message_bodies import ADVANCING_KINDS
from app.models.run.run_status import ACTIVE_RUN_STATUSES
from app.models.session.session_record import SessionRecord
from app.service import depends as service_depends
from app.storage.crud.session_message_crud import SessionMessageCrud
from app.storage.store_engines import main_db_factory


@dataclass(frozen=True)
class OutstandingWork:
    """此刻还在跑的工作：后台命令的标签（按登记先后）与直接派生、还没了结的 Session（按派生关系的顺序）。"""

    commands: tuple[str, ...]
    sessions: tuple[SessionRecord, ...]

    @classmethod
    def of(cls, session_id: int) -> OutstandingWork:
        derived = service_depends.get_session_service().list_derived_sessions(session_id)
        return cls(
            commands=tuple(background_commands().pending(session_id)),
            sessions=tuple(session for session in derived if cls.session_open(session.id)),
        )

    @property
    def labels(self) -> list[str]:
        """给模型看的名字：命令在前，再是派生 Session 的标题。"""
        return [*self.commands, *(session.title for session in self.sessions)]

    @classmethod
    def exists(cls, session_id: int) -> bool:
        """还有没有没了结的工作；「最终」汇报承诺的就是它为假。

        比 :meth:`of` 多算一种：命令已出队、结论正写入队列的那一刻（``has_work``），名单里已经没有它。结论已投进
        发起方队列、发起方还没推进的空档不在这里，由发起方自己的推进判定兜住。
        """
        if background_commands().has_work(session_id):
            return True
        derived = service_depends.get_session_service().list_derived_sessions(session_id)
        return any(cls.session_open(session.id) for session in derived)

    @classmethod
    def session_open(cls, session_id: int) -> bool:
        """这个派生 Session 没了结（逐层，见模块说明）：Run 在活动、下游还有工作，或队列里的消息会让它再推进
        一次——委派刚投完任务说明、第一个 Run 还没开出，或下级的汇报刚投进来、它还没开出 Run，这两个空档里
        它都马上会再跑、再汇报。会不会推进问它的 actor（与调度同一条规则）；没有物化 space 就没有待推进的消息。
        """
        current = service_depends.get_session_service().require_current_run(session_id)
        active = current is not None and current.status in ACTIVE_RUN_STATUSES
        return cls._signals(session_id, active=active, pending=True) or cls.exists(session_id)

    @classmethod
    def open_in(cls, tree: Sequence[SessionRecord]) -> frozenset[int]:
        """派生树（``SessionCrud.list_derivation_tree`` 的结果）里没了结的 Session：与 :meth:`session_open` 同一条
        规则，自下而上批量求值——有信号的会话，连同它们在树里的派生方链，都没了结。当前 Run 与待处理消息各一次
        批量读，只有有待处理消息的才问 actor 会不会推进。"""
        if not tree:
            return frozenset()
        ids = {node.id for node in tree}
        sessions = service_depends.get_session_crud()
        with main_db_factory()() as db:
            active = {
                session_id
                for status in ACTIVE_RUN_STATUSES
                for session_id in sessions.list_ids_with_current_run_status(status, db=db)
            }
            pending = set(SessionMessageCrud().list_session_ids_with_pending(db, kinds=ADVANCING_KINDS))
        derivers = {node.id: node.deriver_session_id for node in tree}
        open_ids: set[int] = set()
        for node_id in ids:
            if not cls._signals(node_id, active=node_id in active, pending=node_id in pending):
                continue
            current: int | None = node_id
            while current in ids and current not in open_ids:
                open_ids.add(current)
                current = derivers[current]
        return frozenset(open_ids)

    @staticmethod
    def _signals(session_id: int, *, active: bool, pending: bool) -> bool:
        """这个会话自己有没了结的信号（不看下级）：Run 在活动、有后台命令，或队列里的消息会让它再推进一次。
        ``pending`` 为假时不问 actor（批量求值已知它没有待处理消息）。"""
        from app.session_runtime.session_runtime_space_registry import session_runtime_spaces

        if active or background_commands().has_work(session_id):
            return True
        if not pending:
            return False
        space = session_runtime_spaces.get(session_id)
        return space is not None and space.actor.would_advance()
