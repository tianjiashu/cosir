"""文件浏览用例的门面：右侧面板的文件浏览器经它读工作区文件与本机文件，两种来源同一套逻辑。

每个用例收一个位置（``FileLocation``：``WorkspaceLocation`` 或 ``LocalLocation``），来源差异——路径写法、存在
语义、展示写法、树根与快照作用域——全在位置里；这里只编排目录浏览（``directory/``）、文件内容（``content/``）、
查找（``search/``）与系统级隐藏设置（``FileBrowserVisibility``）。只读文件内容，可写的只有隐藏设置。

全部方法是同步磁盘 IO，API 经 ``run_read`` 放进工作线程；错误映射见 ``app.api.file_browser.errors``。
"""

import errno
import threading
from collections.abc import Iterator
from pathlib import Path

from app.common.path.file_identity import RootDirectory
from app.service.file_browser.content.file_content import inspect_file, read_text
from app.service.file_browser.directory.ancestor_chain import AncestorChain
from app.service.file_browser.directory.directory_snapshots import (
    DirectoryListing,
    DirectorySnapshots,
)
from app.service.file_browser.file_browser_visibility import FileBrowserVisibility, VisibilityChange
from app.service.file_browser.file_models import DirectoryPage, FileEntry, FileInfo, TextPage
from app.service.file_browser.location.file_location import FileLocation
from app.service.file_browser.search.name_search import search_names
from app.service.file_browser.search.search_paging import file_search_pages, text_search_pages
from app.service.file_browser.search.text_search import search_text


class FileBrowserService:
    """进程单例，只持有两种来源共享的目录快照缓存。"""

    def __init__(self) -> None:
        self._snapshots = DirectorySnapshots()

    def path(self, location: FileLocation) -> Path:
        """读取用的磁盘路径（资源接口据此发文件）。"""
        return location.target()

    def entry(self, location: FileLocation) -> FileEntry:
        """这个路径此刻是什么：目录、文件或读不了（带原因）；界面据此选文件夹列表还是文件预览。
        不判成环（那取决于在哪棵树里看），指向上级目录的链接也是目录。

        异常:
            FileNotFoundError: 路径不存在（失效的链接本身存在，算读不了），包括写法上就不可能存在的：中间某一段其实是
                文件、名字超过系统上限——模型写错的路径常是这样，不该当成读取故障。
            PermissionError: 无权查看它（如所在目录不可进入）。
        """
        try:
            path = location.target()
            return FileEntry.classify(path, location.display(path))
        except NotADirectoryError as exc:
            raise FileNotFoundError(exc.errno, exc.strerror) from exc
        except OSError as exc:
            if exc.errno == errno.ENAMETOOLONG:
                raise FileNotFoundError(exc.errno, exc.strerror) from exc
            raise

    def directory(
        self,
        location: FileLocation,
        cursor: str | None,
        limit: int,
        cancelled: threading.Event | None = None,
    ) -> DirectoryPage:
        """一层目录的分页列表；指回树根到这一层之间任一层的目录链接标为成环，隐藏的条目只计数。"""
        path = location.target()
        root = location.tree_root()
        listing = DirectoryListing(
            location.scope(),
            path,
            location.display(path),
            location.display,
            AncestorChain.between(root, path),
            FileBrowserVisibility.read(),
        )
        return self._snapshots.page(listing, cursor, limit, cancelled)

    def info(self, location: FileLocation) -> FileInfo:
        path = location.target()
        return inspect_file(path, location.display(path))

    def text(
        self,
        location: FileLocation,
        offset: int,
        version: str | None,
        tail: bool,
        before: int | None = None,
        cancelled: threading.Event | None = None,
    ) -> TextPage:
        return read_text(
            location.target(), offset, version, tail, before=before, cancelled=cancelled
        )

    def search_pages(
        self,
        location: FileLocation,
        query: str,
        include_directories: bool,
        offset: int,
        limit: int,
        cancelled: threading.Event,
    ) -> Iterator[dict[str, object]]:
        """在 ``location`` 的树根下按名称查找的分页窗口。

        树根、隐藏设置在返回迭代器之前取好：树根不在、配置坏了在流开始前以普通错误返回（404 / 400），
        流开始后的错误才由流内 error 收敛。
        """
        root = location.tree_root()
        boundary = RootDirectory.at(root)
        visibility = FileBrowserVisibility.read()
        batches = search_names(
            root, boundary, location.display, visibility, query, cancelled, include_directories
        )
        return file_search_pages(batches, offset, limit, cancelled)

    def find_text_pages(
        self,
        location: FileLocation,
        query: str,
        version: str,
        offset: int,
        limit: int,
        cancelled: threading.Event,
    ) -> Iterator[dict[str, object]]:
        """文件内查找的分页窗口；路径在返回迭代器之前解析，错误因此在流开始前返回。"""
        path = location.target()
        return text_search_pages(
            search_text(path, query, version, cancelled), offset, limit, cancelled
        )

    def visibility(self) -> FileBrowserVisibility:
        return FileBrowserVisibility.read()

    def change_visibility(self, paths: list[str], *, ignored: bool) -> VisibilityChange:
        """修改隐藏设置。已有快照不必主动作废：续页时按隐藏设置的 revision 比对，变了即 ``FileConflictError``。"""
        return FileBrowserVisibility.change(paths, ignored=ignored)

    def invalidate(self, location: FileLocation) -> None:
        """丢掉 ``location`` 所在作用域的全部快照（工作区删除时释放它的排序临时文件）。"""
        self._snapshots.invalidate(location.scope())

    def close(self) -> None:
        self._snapshots.close()
