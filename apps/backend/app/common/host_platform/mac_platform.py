"""macOS 的操作系统事实：默认卷不区分大小写，规范路径要按句柄取（``realpath`` 不统一大小写与 firmlink）。"""

from __future__ import annotations

import os
import sys
from pathlib import Path

from app.common.host_platform.posix_platform import PosixPlatform


class MacPlatform(PosixPlatform):
    id = "darwin"
    display_name = "macOS"
    case_sensitive = False
    data_root_in_home = True
    sandbox_grants_enforceable = True
    sandbox_private_loopback = False

    def canonical_path(self, path: str | os.PathLike[str]) -> Path:
        # ``realpath`` 保留输入的大小写与 ``/System/Volumes/Data`` firmlink 前缀，只有打开后问句柄才是磁盘上的写法。
        descriptor = os.open(path, os.O_RDONLY | os.O_NONBLOCK)
        try:
            return self.canonical_path_of(descriptor)
        finally:
            os.close(descriptor)

    def canonical_path_of(self, descriptor: int) -> Path:
        if sys.platform == "darwin":
            import fcntl

            # F_GETPATH 返回该句柄的绝对路径，内核要求 MAXPATHLEN（1024）缓冲区。
            raw = fcntl.fcntl(descriptor, fcntl.F_GETPATH, bytes(1024))
            return Path(os.fsdecode(raw.split(b"\0", 1)[0]))
        raise self._not_native("canonical_path_of")
