"""目录项：按已校验的句柄枚举目录，以及目录项的自然排序。

每一项是什么由 ``FileEntry.classify`` 判定，是否成环由遍历方经 ``AncestorChain`` 判定。链接跟随到哪里就列
哪里（界面看用户自己的文件，不限工作区范围；那是 Agent 的规则）。
"""

import os
import re
from collections.abc import Iterator
from contextlib import contextmanager
from pathlib import Path

from app.common.host_platform import HostPlatform
from app.service.file_browser.file_models import FileEntry


@contextmanager
def directory_entries(path: Path) -> Iterator[Iterator[os.DirEntry[str]]]:
    """按打开的目录句柄枚举：句柄期间目录不能被换掉，枚举的就是校验过的那个目录（平台差异在 ``HostPlatform``）。"""
    platform = HostPlatform.current()
    descriptor = platform.open_directory(path)
    try:
        with os.scandir(platform.scandir_target(descriptor)) as scan:
            yield scan
    finally:
        os.close(descriptor)


def natural_key(entry: FileEntry) -> tuple[bool, list[tuple[int, str | int]], str]:
    parts = [
        (1, int(p)) if p.isdecimal() else (0, p.casefold()) for p in re.split(r"(\d+)", entry.name)
    ]
    return entry.kind != "directory", parts, entry.name
