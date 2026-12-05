"""Linux（以及其他未单独适配的类 Unix）的操作系统事实：卷区分大小写，句柄的位置从 ``/proc`` 读。"""

from __future__ import annotations

import os
from pathlib import Path

from app.common.host_platform.host_platform import HostPlatform
from app.common.host_platform.posix_platform import PosixPlatform


class LinuxPlatform(PosixPlatform):
    id = "linux"
    display_name = "Linux"
    case_sensitive = True
    data_root_in_home = False
    sandbox_grants_enforceable = False
    sandbox_private_loopback = True

    def canonical_path(self, path: str | os.PathLike[str]) -> Path:
        # 别的平台上 ``realpath`` 也能跑，但给出的是那个平台的口径，所以同样只认真实平台。
        if self is HostPlatform.native():
            return Path(os.path.realpath(path, strict=True))
        raise self._not_native("canonical_path")

    def canonical_path_of(self, descriptor: int) -> Path:
        if self is HostPlatform.native():
            return Path(os.readlink(f"/proc/self/fd/{descriptor}"))
        raise self._not_native("canonical_path_of")
