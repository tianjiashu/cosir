"""macOS 与 Linux 共有的操作系统事实（描述符枚举目录、可 fsync 目录、会话与信号、``/bin/sh``、账户数据库）。"""

from __future__ import annotations

import contextlib
import os
import posixpath
import signal
import sys
import threading
from collections.abc import Mapping
from typing import Any

from app.common.host_platform.host_platform import AbsolutePathText, HostPlatform

_POSIX_SH = "/bin/sh"


class PosixPlatform(HostPlatform):
    windows = False
    separators = ("/",)
    executable_suffix = ""
    pseudo_file_tree_roots = ("/proc", "/sys", "/dev")

    def absolute_path(self, raw: str) -> AbsolutePathText:
        if not posixpath.isabs(raw):
            raise ValueError(f"not an absolute path: {raw!r}")
        # normpath 保留恰好两个前导分隔符（POSIX 允许实现另作解释），这里按普通的根折叠，与前端同样只认一个 ``/``。
        return AbsolutePathText("", "/" + posixpath.normpath(raw).lstrip("/"))

    def open_directory(self, path: str | os.PathLike[str]) -> int:
        if sys.platform != "win32":
            # 非阻塞：路径在检查后被换成 FIFO 时不挂住线程（O_DIRECTORY 会让它直接失败）。
            return os.open(path, os.O_RDONLY | os.O_DIRECTORY | os.O_NONBLOCK)
        raise self._not_native("open_directory")

    def scandir_target(self, descriptor: int) -> int | str:
        return descriptor

    def regular_file_open_flags(self) -> int:
        if sys.platform != "win32":
            return os.O_RDONLY | os.O_NONBLOCK
        raise self._not_native("regular_file_open_flags")

    def sync_directory(self, path: str | os.PathLike[str]) -> None:
        if sys.platform != "win32":
            descriptor = os.open(path, os.O_RDONLY)
            try:
                os.fsync(descriptor)
            finally:
                os.close(descriptor)
            return
        raise self._not_native("sync_directory")

    def is_directory_reparse_point(self, path: str | os.PathLike[str]) -> bool:
        return False

    def detached_process_options(self) -> dict[str, Any]:
        return {"start_new_session": True}

    def kill_process_group(self, pid: int) -> None:
        if sys.platform != "win32":
            # 自成会话的进程号即组号。组里只剩僵尸进程时 macOS 报 EPERM，与「已不在」同样算结束。
            with contextlib.suppress(ProcessLookupError, PermissionError):
                os.killpg(pid, signal.SIGKILL)
            return
        raise self._not_native("kill_process_group")

    def interrupt_main_thread(self) -> None:
        # ``raise_signal`` 只投给调用线程（检测线程），主线程阻塞在 IO 等待里不会被唤醒，关闭会被推迟到它
        # 自己醒来；``pthread_kill`` 直接投给主线程。
        if sys.platform != "win32":
            main_thread_id = threading.main_thread().ident
            assert main_thread_id is not None
            signal.pthread_kill(main_thread_id, signal.SIGINT)
            return
        raise self._not_native("interrupt_main_thread")

    def command_interpreter(self, environ: Mapping[str, str]) -> str | None:
        # 固定 ``/bin/sh``，不依赖 PATH 是否含 ``/bin``。
        return _POSIX_SH if os.path.isfile(_POSIX_SH) and os.access(_POSIX_SH, os.X_OK) else None

    def login_shell(self) -> str | None:
        if sys.platform != "win32":
            import pwd

            return pwd.getpwuid(os.getuid()).pw_shell or None
        raise self._not_native("login_shell")
