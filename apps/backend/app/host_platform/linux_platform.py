"""Linux（以及其他未单独适配的类 Unix）的操作系统事实：卷区分大小写，句柄的位置从 ``/proc`` 读。"""

from __future__ import annotations

import os
from pathlib import Path

from app.host_platform.posix_platform import PosixPlatform


class LinuxPlatform(PosixPlatform):
    id = "linux"
    display_name = "Linux"
    case_sensitive = True

    def canonical_path(self, path: str | os.PathLike[str]) -> Path:
        return Path(os.path.realpath(path, strict=True))

    def canonical_path_of(self, descriptor: int) -> Path:
        return Path(os.readlink(f"/proc/self/fd/{descriptor}"))
