"""目录快照：一次目录读取扫描出的排序结果，供后续游标分页复用。

第一页扫描整个目录并排好序（``DirectoryIndex``），之后的页按游标从同一份快照里取，保证翻页期间顺序稳定、
不重复也不遗漏。目录本身、隐藏设置或快照过期任何一项变了，游标即作废（``FileConflictError``），前端从头读。
快照只是有界缓存：按创建时间过期、按数量淘汰，淘汰与失效都负责释放大目录落在系统临时目录的排序文件。

工作区目录与本机目录共用这一套（``FileBrowserService`` 持有一份），差别只由位置（``FileLocation``）给出：
作用域键（失效按它整批作废，快照只在同一作用域内复用）、界面看到的路径写法与这棵树的祖先链（成环判定）。
隐藏设置是系统级的一份，两种来源同样按条目的绝对路径判断。
"""

import threading
import time
import uuid
from collections import OrderedDict
from collections.abc import Callable, Iterator
from dataclasses import dataclass
from pathlib import Path

from app.common.config.logging.logger import log
from app.service.file_browser.content.file_content import version_of
from app.service.file_browser.directory.ancestor_chain import AncestorChain
from app.service.file_browser.directory.directory_entries import directory_entries
from app.service.file_browser.directory.directory_index import DirectoryIndex
from app.service.file_browser.file_browser_visibility import FileBrowserVisibility
from app.service.file_browser.file_models import DirectoryPage, FileConflictError, FileEntry


@dataclass(frozen=True)
class DirectoryListing:
    """一次目录读取的调用方事实；``path`` 由调用方校验过。"""

    # 作用域键（``FileLocation.scope``）：同一棵树一个；祖先链依赖树根，换根即换作用域、不复用快照。
    scope: str
    path: Path
    # 界面看到的这个目录的路径；快照按它登记与比对。
    display: str
    # 子项在界面上的路径写法（工作区内相对根，本机为绝对路径）。
    display_of: Callable[[Path], str]
    ancestors: AncestorChain
    visibility: FileBrowserVisibility


@dataclass
class DirectorySnapshot:
    scope: str
    path: str
    version: str
    entries: DirectoryIndex
    created: float
    visibility_revision: str
    hidden_count: int


class DirectorySnapshots:
    """进程内的目录快照缓存；全部状态在 ``_lock`` 内读写，分页可能来自不同请求线程。"""

    TTL_SECONDS = 120
    # 两种来源共享一份缓存（每个本机标签的树根各是一个作用域），所以比单一来源时大一倍。
    CAPACITY = 32

    def __init__(self) -> None:
        self._snapshots: OrderedDict[str, DirectorySnapshot] = OrderedDict()
        self._lock = threading.Lock()

    def page(
        self,
        listing: DirectoryListing,
        cursor: str | None,
        limit: int,
        cancelled: threading.Event | None = None,
    ) -> DirectoryPage:
        """没有游标时扫描并建新快照，有游标时从已有快照取下一页。

        异常:
            ValueError: 游标格式无效。
            FileConflictError: 游标对应的快照已过期，或目录、隐藏设置在翻页期间变了。
            InterruptedError: 扫描期间请求被取消。
        """
        version = version_of(listing.path.stat())
        if cursor:
            token, offset, snapshot = self._resume(listing, version, cursor)
        else:
            snapshot = self._scan(listing, version, cancelled)
            token, offset = self._store(snapshot), 0
        end = offset + limit
        with self._lock:
            if token not in self._snapshots:
                raise FileConflictError("目录已变化，请刷新")
            return DirectoryPage(
                listing.display,
                snapshot.entries.page(offset, limit),
                f"{token}:{end}" if end < snapshot.entries.total else None,
                snapshot.entries.total,
                snapshot.hidden_count,
            )

    def __len__(self) -> int:
        with self._lock:
            return len(self._snapshots)

    def invalidate(self, scope: str) -> None:
        with self._lock:
            for token in list(self._snapshots):
                if self._snapshots[token].scope == scope:
                    self._snapshots.pop(token).entries.close()

    def close(self) -> None:
        with self._lock:
            for snapshot in self._snapshots.values():
                snapshot.entries.close()
            self._snapshots.clear()

    def _resume(
        self, listing: DirectoryListing, version: str, cursor: str
    ) -> tuple[str, int, DirectorySnapshot]:
        # 取到的快照随返回值带出：放锁后它可能被并发淘汰，最后取页时按 token 是否还在判定作废。
        try:
            token, position = cursor.rsplit(":", 1)
            offset = int(position)
        except ValueError as exc:
            raise ValueError("目录游标无效") from exc
        with self._lock:
            try:
                snapshot = self._snapshots[token]
            except KeyError as exc:
                raise FileConflictError("目录分页已过期，请刷新") from exc
        if (
            snapshot.scope != listing.scope
            or snapshot.path != listing.display
            or snapshot.visibility_revision != listing.visibility.revision
            or snapshot.version != version
            or time.monotonic() - snapshot.created > self.TTL_SECONDS
        ):
            raise FileConflictError("目录已变化，请刷新")
        if offset < 0:
            raise ValueError("目录游标无效")
        return token, offset, snapshot

    def _scan(
        self, listing: DirectoryListing, version: str, cancelled: threading.Event | None
    ) -> DirectorySnapshot:
        start = time.monotonic()
        hidden_count = 0

        def iter_entries() -> Iterator[FileEntry]:
            nonlocal hidden_count
            if listing.visibility.hides(listing.path):
                hidden_count = 1
                return
            with directory_entries(listing.path) as scan:
                for item in scan:
                    if cancelled is not None and cancelled.is_set():
                        raise InterruptedError("目录请求已取消")
                    child = listing.path / item.name
                    if listing.visibility.hides(child):
                        hidden_count += 1
                        continue
                    yield listing.ancestors.listed(child, listing.display_of(child))

        entries = DirectoryIndex(iter_entries(), cancelled)
        if cancelled is not None and cancelled.is_set():
            entries.close()
            raise InterruptedError("目录请求已取消")
        if version_of(listing.path.stat()) != version:
            entries.close()
            raise FileConflictError("目录扫描期间发生变化，请重试")
        log.info(
            "directory_loaded",
            extra={
                "msg": "目录读取完成",
                "data": {
                    "scope": listing.scope,
                    "path": listing.display,
                    "entries": entries.total,
                    "duration_ms": round((time.monotonic() - start) * 1000),
                },
            },
        )
        return DirectorySnapshot(
            listing.scope,
            listing.display,
            version,
            entries,
            time.monotonic(),
            listing.visibility.revision,
            hidden_count,
        )

    def _store(self, snapshot: DirectorySnapshot) -> str:
        token = uuid.uuid4().hex
        with self._lock:
            self._snapshots[token] = snapshot
            for old_token in list(self._snapshots):
                if time.monotonic() - self._snapshots[old_token].created > self.TTL_SECONDS:
                    self._snapshots.pop(old_token).entries.close()
            while len(self._snapshots) > self.CAPACITY:
                self._snapshots.popitem(last=False)[1].entries.close()
        return token
