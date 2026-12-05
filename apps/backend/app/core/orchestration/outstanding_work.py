"""一个 Session 交出去、还没了结的工作：「没了结」的唯一口径。

读它的地方必须同一个口径，否则一处说「还在等」、另一处说「没有可等的」：派生汇报的三态结局与点名、
``wait_messages`` 能不能挂起、驱动开始时的未完成事项通知、委派子会话停下时的提醒、``session_read`` 的
「在等什么 / 还会不会再汇报」、空闲停止要不要通知派生方、分叉入口与看板。

「没了结」问的是「还会不会有结果回到我这里」。交出去的工作有两类：自己的后台命令（经端口
``background_commands`` 问终端工具层），与派生 Session。派生 Session 没了结是逐层判定的：

- 它此刻就会推进：Run 在活动，或队列里的消息会让它再推进一次（刚建好、任务说明还在等第一个 Run；下级的
  汇报刚投进来、还没开出 Run）——推进与否问它的 actor，与调度同一条规则；
- 或它自己答完了、它的下游（后台命令或再下一层派生 Session）还在跑，**且**下游回来时它会自己接着跑
  （``AutoRunBudget.resumes``）：下游的结论或停止通知会让它再跑一次、再汇报。额度用完（连续自动 Run 到上限，
  或上一个 Run 失败）时它不会，它最后一份汇报是「已暂停」（``reporting``），等它的派生方不能再等它。

提议开出的会话（``start_session``）不是派生：它归用户，不算提议方交出去的工作。

另有一个不同的问题：「名下还有没有工作在跑」（:meth:`OutstandingWork.has_running_work`），不管回不回得来，
给停止判断有没有可收回的用。

同一条规则两个求值方向：逐个自上而下（:meth:`OutstandingWork.session_open`，汇报、等待、停止这些一次只问一个会话的
地方用），整棵派生树自下而上批量（:meth:`OutstandingWork.open_in`，看板一次要答整棵树）。

只读事实（派生关系、当前 Run 与最近的 Run、队列、后台命令登记），不持有状态；同步读库，调用方在工作线程里调用。
"""

from __future__ import annotations

from collections.abc import Sequence
from dataclasses import dataclass

from app.core.tool.background_commands import background_commands
from app.core.workflow.auto_run_budget import AutoRunBudget
from app.core.workflow.message_queue.message_bodies import ADVANCING_KINDS
from app.models.run.run_status import ACTIVE_RUN_STATUSES
from app.models.session.session_record import SessionRecord
from app.service import depends as service_depends
from app.storage.crud.session_message_crud import SessionMessageCrud
from app.storage.store_engines import main_db_factory


@dataclass(frozen=True)
class OutstandingWork:
    """此刻还会回到这个会话的工作：后台命令的标签（按登记先后）与直接派生、还没了结的 Session（按派生关系的顺序）。"""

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
        """还有没有会回到这个会话的工作；「最终」汇报承诺的就是它为假。

        比 :meth:`of` 多算一种：命令已出队、结论正写入队列的那一刻（``has_work``），名单里已经没有它。结论已投进
        发起方队列、发起方还没推进的空档不在这里，由发起方自己的推进判定（:meth:`session_open`）兜住。
        """
        if background_commands().has_work(session_id):
            return True
        derived = service_depends.get_session_service().list_derived_sessions(session_id)
        return any(cls.session_open(session.id) for session in derived)

    @classmethod
    def session_open(cls, session_id: int) -> bool:
        """这个派生 Session 没了结：此刻就会推进，或下游还有工作且下游回来时它会自己接着跑（见模块说明）。"""
        current = service_depends.get_session_service().require_current_run(session_id)
        active = current is not None and current.status in ACTIVE_RUN_STATUSES
        if cls._advancing(session_id, active=active, pending=True):
            return True
        return AutoRunBudget.read(session_id).resumes and cls.exists(session_id)

    @classmethod
    def has_running_work(cls, session_id: int) -> bool:
        """名下（整棵派生子树）还有没有工作在跑，不管结果回不回得到这个会话；停止判断有没有可收回的用。

        与 :meth:`exists` 的差别只在已暂停的下级：它不会再汇报，但它底下的命令或会话还在跑，停止仍要收回它们。
        """
        if background_commands().has_work(session_id):
            return True
        tree = service_depends.get_session_service().list_derivation_tree(session_id)
        return any(
            background_commands().has_work(node.id) or cls.session_open(node.id) for node in tree
        )

    @classmethod
    def open_in(cls, tree: Sequence[SessionRecord]) -> frozenset[int]:
        """派生树（``SessionCrud.list_derivation_tree`` 的结果）里没了结的 Session：与 :meth:`session_open` 同一条
        规则，自下而上批量求值——此刻就会推进的会话，与（下游回来时会接着跑的）有后台命令的会话没了结；没了结的
        会话让它的派生方也没了结，沿派生方链向上传，传到下游回来也不会接着跑的会话为止（它已交出「已暂停」）。
        当前 Run、待处理消息与额度各一次批量读，只有有待处理消息的才问 actor 会不会推进。"""
        if not tree:
            return frozenset()
        ids = [node.id for node in tree]
        sessions = service_depends.get_session_crud()
        with main_db_factory()() as db:
            active = {
                session_id
                for status in ACTIVE_RUN_STATUSES
                for session_id in sessions.list_ids_with_current_run_status(status, db=db)
            }
            pending = set(SessionMessageCrud().list_session_ids_with_pending(db, kinds=ADVANCING_KINDS))
        budgets = AutoRunBudget.read_many(ids)
        derivers = {node.id: node.deriver_session_id for node in tree}
        open_ids: set[int] = set()

        def mark(node_id: int | None) -> None:
            # 一个下级没了结：沿派生方链向上，直到链出了这棵树、已经标过，或派生方不会接着跑。
            while node_id in derivers and node_id not in open_ids and budgets[node_id].resumes:
                open_ids.add(node_id)
                node_id = derivers[node_id]

        for node_id in ids:
            if cls._advancing(node_id, active=node_id in active, pending=node_id in pending):
                open_ids.add(node_id)
                mark(derivers[node_id])
            elif background_commands().has_work(node_id):
                mark(node_id)
        return frozenset(open_ids)

    @staticmethod
    def _advancing(session_id: int, *, active: bool, pending: bool) -> bool:
        """这个会话此刻就会推进（不看下游、不看额度）：Run 在活动，或队列里的消息会让它再推进一次。
        ``pending`` 为假时不问 actor（批量求值已知它没有待处理消息）。"""
        from app.session_runtime.session_runtime_space_registry import session_runtime_spaces

        if active:
            return True
        if not pending:
            return False
        space = session_runtime_spaces.get(session_id)
        return space is not None and space.actor.would_advance()
