"""按文件名查找：从树根按展示路径遍历，流式返回命中的条目。

查询含 ``*?[`` 时按 glob 匹配，否则按子串匹配，都不区分大小写；含 ``/`` 时匹配相对树根的路径，否则只匹配
文件名。每条祖先链独立检测链接环（``AncestorChain``，同一目录经不同路径可达仍会展开）；这里不另记已访问集合，
成环判定是防止指回祖先的目录链接让遍历不终止的唯一手段。取消不等整树结束。不可读的条目与目录计入跳过
数并按原因汇总，不中断遍历。

搜索的范围是树根（工作区根，或本机标签此刻的根）：链接到树根外的目录不往里走（目录树里照样能展开它），
否则一个指向 ``/`` 的链接会让它扫整块盘；``/proc``、``/sys``、``/dev`` 这类伪文件树也不进（规则只在
``DeviceFiles``），本机标签以 ``/`` 为根时它们就在树里。「在不在范围里」只在这里判，读取本身不限范围。
"""

import fnmatch
import threading
import time
from collections.abc import Callable, Iterator
from pathlib import Path

from app.core.permission.device_files import DeviceFiles
from app.service.file_browser.directory.ancestor_chain import AncestorChain
from app.service.file_browser.directory.directory_entries import directory_entries
from app.service.file_browser.file_browser_visibility import FileBrowserVisibility
from app.service.file_browser.file_models import FileEntry, SearchBatch
from app.common.path.file_identity import RootDirectory

# 攒够这么多条或距上一批超过这么久就交出一批，前端边搜边显示。
_BATCH_ENTRIES = 100
_BATCH_SECONDS = 0.25


def search_names(
    root: Path,
    boundary: RootDirectory,
    display_of: Callable[[Path], str],
    visibility: FileBrowserVisibility,
    query: str,
    cancelled: threading.Event,
    include_directories: bool = False,
) -> Iterator[SearchBatch]:
    """``root`` 是展示写法的树根，``boundary`` 是它解析链接后的身份（调用方先取好，树根不在时在流开始前报错）。

    条目路径按 ``display_of`` 写（工作区为相对路径，本机为绝对路径）。最后一批 ``complete`` 为真；被取消时
    不交出最后一批。
    """
    devices = DeviceFiles.current()
    stack = [(root, AncestorChain.between(root, root))]
    batch: list[FileEntry] = []
    skipped = 0
    skipped_reasons: dict[str, int] = {}
    pattern = query.casefold()
    glob = any(char in query for char in "*?[")
    last_emit = time.monotonic()

    def skip(reason: str) -> None:
        nonlocal skipped
        skipped += 1
        skipped_reasons[reason] = skipped_reasons.get(reason, 0) + 1

    while stack and not cancelled.is_set():
        directory, ancestors = stack.pop()
        try:
            with directory_entries(directory) as scan:
                for item in scan:
                    if cancelled.is_set():
                        return
                    path = directory / item.name
                    if visibility.hides(path):
                        continue
                    entry = ancestors.listed(path, display_of(path))
                    if (
                        entry.kind == "directory"
                        and entry.symlink
                        and not boundary.contains(path.resolve())
                    ):
                        skip("链接到搜索范围外的目录不搜索")
                    elif entry.kind == "directory" and devices.reaches_device(path):
                        skip("系统伪文件目录不搜索")
                    elif entry.kind == "directory":
                        stack.append((path, ancestors.enter(path)))
                    elif entry.kind == "unavailable":
                        skip(entry.hint or "条目不可读取")
                    if entry.kind == "file" or (include_directories and entry.kind == "directory"):
                        haystack = path.relative_to(root).as_posix() if "/" in query else path.name
                        if (
                            fnmatch.fnmatchcase(haystack.casefold(), pattern)
                            if glob
                            else pattern in haystack.casefold()
                        ):
                            batch.append(entry)
                    if (
                        len(batch) >= _BATCH_ENTRIES
                        or time.monotonic() - last_emit > _BATCH_SECONDS
                    ):
                        yield SearchBatch(batch, skipped, False, dict(skipped_reasons))
                        batch, last_emit = [], time.monotonic()
        except OSError:
            skip("目录无法读取或扫描期间已变化")
    if not cancelled.is_set():
        yield SearchBatch(batch, skipped, True, dict(skipped_reasons))
