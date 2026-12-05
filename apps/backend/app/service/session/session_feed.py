"""Session 推送的进程内通道：侧栏、命令面板、页头与后台任务看板共用一条连接，送两类事实。

- **状态**：Session 状态是几项正交的事实（见 ``app.models.session.session_status``）：执行状态的事实源是
  ``RunModel.status``（经 Session 当前 Run 指针读取）；等你回答的是 HITL 等待占位行，等你批准的是进程内
  等待的终端批准（计在显示它的会话上），后者只在这里合入；结果是否已读在 ``SessionExtra``。在 Run 开始、
  状态变化、工具调用状态迁移、终端批准变化或已读变化时现读并转发。
- **删除**：Session 删除提交后，这次实际删除的全部 id（含委派子会话与未开始的会话）。前端据此丢掉
  这些会话的状态并离开正在看的已删会话；删除接口的回包不再是前端得知删除的途径。
- **目录失效**：侧栏目录（工作区列表、各工作区的侧栏 Session）的写入方在提交后通知「这块目录变了」，
  前端据此重读目录接口。只推失效、不推内容：目录接口仍是唯一事实源，这里不复制目录投影。前端的
  目录刷新只来自这里（外加首次加载与重连后的整体重读），不再由页面事件推断，所以后台会话的
  分叉、标题与排序变化也能及时出现在侧栏。

这里不保存事实。漏掉的事件（订阅与整表读取交错、进程内投递失败、连接断开期间）由订阅端收敛：
状态与删除靠流周期重发的整表（整表就是全部现存 Session，前端按它对账存在性；id 自增不复用），
目录靠前端重连后的整体重读；不在这里为低概率时序叠加防御。
"""

from __future__ import annotations

import asyncio
from collections.abc import Callable
from dataclasses import dataclass, field, replace
from threading import Lock

from app.common.config.logging.logger import log
from app.core.tool.terminal_approval.terminal_approval_registry import terminal_approvals
from app.models.session.session_kind import USER_FACING_SESSION_TYPES, SessionType
from app.models.session.session_status import SessionStatus
from app.storage.crud.session_crud import SessionCrud

SessionStatuses = dict[int, SessionStatus]


@dataclass(frozen=True)
class CatalogChange:
    """一批目录失效：工作区列表变了（前端整体重读），或这些工作区的侧栏 Session 变了。"""

    workspaces: bool = False
    workspace_ids: frozenset[int] = field(default_factory=frozenset)

    def __bool__(self) -> bool:
        return self.workspaces or bool(self.workspace_ids)


@dataclass(frozen=True)
class SessionFeedBatch:
    statuses: SessionStatuses
    catalog: CatalogChange
    removed: frozenset[int] = frozenset()


class SessionFeedSubscription:
    """一个订阅者待发送的变化：同一 Session 的状态只留最新值、目录失效按工作区去重、删除的 id 多批合并，
    慢消费者不会积压。

    删除单独攒一份、不进状态的「只留最新值」：已删的 Session 不再有状态可发，待发状态里剔除它们；
    之后到达的这些 id 的状态（删除提交前读到、迟到投递的）在连接存续期间一律丢掉，所以已删 id 另记一份、
    不随 ``take`` 清空（id 自增不复用，集合只随这条连接上的删除增长）。

    只在所属事件循环线程上读写（发布方经 ``call_soon_threadsafe`` 投递）。
    """

    def __init__(self, loop: asyncio.AbstractEventLoop) -> None:
        self.loop = loop
        self.changed = asyncio.Event()
        self._statuses: SessionStatuses = {}
        self._workspaces = False
        self._workspace_ids: set[int] = set()
        self._removed: set[int] = set()
        self._deleted: set[int] = set()

    def offer_statuses(self, statuses: SessionStatuses) -> None:
        self._statuses.update(
            (session_id, status)
            for session_id, status in statuses.items()
            if session_id not in self._deleted
        )
        self.changed.set()

    def offer_removed(self, session_ids: frozenset[int]) -> None:
        self._removed.update(session_ids)
        self._deleted.update(session_ids)
        for session_id in session_ids:
            self._statuses.pop(session_id, None)
        self.changed.set()

    def offer_catalog(self, change: CatalogChange) -> None:
        self._workspaces = self._workspaces or change.workspaces
        self._workspace_ids.update(change.workspace_ids)
        self.changed.set()

    def take(self) -> SessionFeedBatch:
        batch = SessionFeedBatch(
            self._statuses,
            CatalogChange(self._workspaces, frozenset(self._workspace_ids)),
            frozenset(self._removed),
        )
        self._statuses, self._workspaces, self._workspace_ids, self._removed = {}, False, set(), set()
        self.changed.clear()
        return batch


class SessionFeed:
    """进程级单例，由 ``app.service.depends.get_session_feed`` 装配。

    读库对象在第一次真正读取时才创建：投影路径（含不初始化存储的单测）每个 Run 事件都会发布，
    没有订阅者时不应碰存储引擎。各 ``publish_*`` 可在任意线程调用，调用方须在自己的事务提交之后
    调用（推送出去的失效会立刻引来前端重读）。
    """

    def __init__(self) -> None:
        self._lock = Lock()
        self._subscriptions: set[SessionFeedSubscription] = set()
        self._session_crud: SessionCrud | None = None

    @property
    def _sessions(self) -> SessionCrud:
        if self._session_crud is None:
            self._session_crud = SessionCrud()
        return self._session_crud

    def subscribe(self, loop: asyncio.AbstractEventLoop) -> SessionFeedSubscription:
        subscription = SessionFeedSubscription(loop)
        with self._lock:
            self._subscriptions.add(subscription)
        return subscription

    def unsubscribe(self, subscription: SessionFeedSubscription) -> None:
        with self._lock:
            self._subscriptions.discard(subscription)

    def statuses(self) -> SessionStatuses:
        """当前全部现存 Session（含委派子会话与没有 Run 的未开始会话）的状态（整表帧与周期对账）。

        前端拿它对账存在性：不在整表里的 Session 就是已删除的，所以这里不能按类型或有无 Run 过滤。
        """
        approvals = terminal_approvals.displayed_counts()
        return {
            session_id: self._with_approvals(status, approvals[session_id])
            for session_id, status in self._sessions.list_statuses().items()
        }

    def publish_status(self, session_id: int) -> None:
        """Session 状态可能变化后调用（Run 开始或迁移、工具调用状态迁移、撤回回合、已读变化）：现读该 Session 的
        状态并投给全部订阅者。

        没有订阅者时不读库；Session 已被删除时不发（删除由 :meth:`publish_removed` 告知）。
        """
        subscriptions = self._snapshot()
        if not subscriptions:
            return
        try:
            status = self._sessions.get_status(session_id)
        except KeyError:
            return
        status = self._with_approvals(status, len(terminal_approvals.displayed(session_id)))
        self._deliver(subscriptions, lambda subscription: subscription.offer_statuses({session_id: status}))

    def publish_catalog(self, workspace_id: int, session_type: SessionType) -> None:
        """一个 Session 的目录行变了（建、删、改标题、开新 Run 刷新排序时间）。

        只有侧栏会话（``USER_FACING_SESSION_TYPES``）进目录：委派子 Agent 的变化不引起
        目录重读。规则只在这一处，写入方不各自判断。
        """
        if session_type not in USER_FACING_SESSION_TYPES:
            return
        change = CatalogChange(workspace_ids=frozenset({workspace_id}))
        self._deliver(self._snapshot(), lambda subscription: subscription.offer_catalog(change))

    def publish_session_catalog(self, session_id: int) -> None:
        """同 :meth:`publish_catalog`，给只持有 Session id 的事件路径（Run 开始）：有订阅者时才读库，
        Session 已被删除时不发（删除方自己发过）。"""
        if not self._snapshot():
            return
        try:
            session = self._sessions.get(session_id)
        except KeyError:
            return
        self.publish_catalog(session.workspace_id, session.session_type)

    def publish_removed(self, session_ids: frozenset[int]) -> None:
        """这批 Session 已删除（删除事务已提交）：投给全部订阅者。

        唯一调用方是 ``SessionService.finalize_deleted_session_spaces``（删除会话与删除工作区共用），
        传入的是这次实际删除的全部 id。没有订阅者时不积压：之后连上的订阅者从整表帧得知现存集合。
        """
        if not session_ids:
            return
        subscriptions = self._snapshot()
        log.info(
            "session_feed_removed_published",
            extra={
                "msg": "Session 删除已推送",
                "data": {
                    "session_ids": sorted(session_ids),
                    "count": len(session_ids),
                    "subscribers": len(subscriptions),
                },
            },
        )
        self._deliver(subscriptions, lambda subscription: subscription.offer_removed(session_ids))

    def publish_workspaces(self) -> None:
        """工作区列表变了（建、删工作区）：前端整体重读目录。"""
        change = CatalogChange(workspaces=True)
        self._deliver(self._snapshot(), lambda subscription: subscription.offer_catalog(change))

    @staticmethod
    def _with_approvals(status: SessionStatus, approvals: int) -> SessionStatus:
        """库里读不到进程内等待的终端批准，在这里合入；它与 HITL 提问分开计数，界面分别显示待审批与待回答。"""
        return replace(status, awaiting_approvals=approvals)

    def _snapshot(self) -> tuple[SessionFeedSubscription, ...]:
        with self._lock:
            return tuple(self._subscriptions)

    @staticmethod
    def _deliver(
        subscriptions: tuple[SessionFeedSubscription, ...],
        offer: Callable[[SessionFeedSubscription], None],
    ) -> None:
        for subscription in subscriptions:
            try:
                subscription.loop.call_soon_threadsafe(offer, subscription)
            except RuntimeError:
                # 订阅者的事件循环已关闭：连接正在收尾，交给它自己的 finally 退订。
                log.debug(
                    "session_feed_subscriber_closed",
                    extra={"msg": "Session 推送订阅者的事件循环已关闭", "data": {}},
                )
