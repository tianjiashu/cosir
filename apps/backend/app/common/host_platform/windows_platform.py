"""Windows 的操作系统事实：盘符与 UNC 写法、设备名、按句柄取最终路径、目录句柄、reparse point、无窗口子进程。"""

from __future__ import annotations

import contextlib
import ntpath
import os
import shutil
import signal
import sys
from collections.abc import Mapping
from pathlib import Path
from typing import Any

from app.common.host_platform.host_platform import AbsolutePathText, HostPlatform

# ``subprocess.CREATE_NO_WINDOW``；写成数值，任何宿主上都能问这条事实（标准库只在 Windows 上定义该常量）。
_CREATE_NO_WINDOW = 0x08000000


class WindowsPlatform(HostPlatform):
    id = "win32"
    display_name = "Windows"
    windows = True
    separators = ("\\", "/")
    case_sensitive = False
    executable_suffix = ".exe"
    pseudo_file_tree_roots = ()
    data_root_in_home = True
    sandbox_grants_enforceable = False
    sandbox_private_loopback = False

    # 在任意目录下、带任意扩展名都指向设备的名字。
    DEVICE_NAMES = frozenset(
        {
            "CON",
            "PRN",
            "AUX",
            "NUL",
            "CONIN$",
            "CONOUT$",
            *(f"COM{suffix}" for suffix in "123456789¹²³"),
            *(f"LPT{suffix}" for suffix in "123456789¹²³"),
        }
    )

    @classmethod
    def is_device_name(cls, name: str) -> bool:
        """这一段名字在 Windows 上是否指向设备；纯名字规则，任何宿主上都能问。

        不看扩展名与尾部的空格和点，冒号后的部分也不看（``nul.txt``、``COM1:``、``con .md`` 都是设备）。
        Windows 11 已不再把带扩展名的写法当设备，这里按旧规则保守判定。
        """

        stem = name.rstrip(" .").split(":", 1)[0].split(".", 1)[0].rstrip(" ").upper()
        return stem in cls.DEVICE_NAMES

    def absolute_path(self, raw: str) -> AbsolutePathText:
        drive, rest = ntpath.splitdrive(ntpath.normpath(raw)) if ntpath.isabs(raw) else ("", "")
        if not drive:
            # 不带盘符的 ``\x`` 指「当前驱动器」，不是确定的位置（同前端 ``LocalPath``）。
            raise ValueError(f"not an absolute path: {raw!r}")
        unc = drive.startswith("\\\\")
        return AbsolutePathText(
            drive.replace("\\", "/") if unc else drive.upper(), rest.replace("\\", "/")
        )

    def canonical_path(self, path: str | os.PathLike[str]) -> Path:
        # ``realpath(strict=True)`` 内部以 FILE_FLAG_BACKUP_SEMANTICS 打开并取 GetFinalPathNameByHandleW，目录同样
        # 适用（``os.open`` 在 Windows 上打不开目录）。
        if sys.platform == "win32":
            return Path(os.path.realpath(path, strict=True))
        raise self._not_native("canonical_path")

    def canonical_path_of(self, descriptor: int) -> Path:
        if sys.platform == "win32":
            import ctypes
            import msvcrt
            from ctypes import wintypes

            kernel = ctypes.WinDLL("kernel32", use_last_error=True)
            get_path = kernel.GetFinalPathNameByHandleW
            get_path.argtypes = [wintypes.HANDLE, wintypes.LPWSTR, wintypes.DWORD, wintypes.DWORD]
            get_path.restype = wintypes.DWORD
            handle = msvcrt.get_osfhandle(descriptor)
            length = get_path(handle, None, 0, 0)
            if not length:
                raise ctypes.WinError(ctypes.get_last_error())
            buffer = ctypes.create_unicode_buffer(length + 1)
            if not get_path(handle, buffer, len(buffer), 0):
                raise ctypes.WinError(ctypes.get_last_error())
            # 去掉扩展长度前缀：``\\?\UNC\server\share`` 写回 ``\\server\share``，``\\?\C:\`` 写回 ``C:\``。
            value = buffer.value
            if value.startswith("\\\\?\\UNC\\"):
                value = "\\\\" + value[8:]
            elif value.startswith("\\\\?\\"):
                value = value[4:]
            return Path(value)
        raise self._not_native("canonical_path_of")

    def open_directory(self, path: str | os.PathLike[str]) -> int:
        if sys.platform == "win32":
            import ctypes
            import msvcrt
            from ctypes import wintypes

            kernel = ctypes.WinDLL("kernel32", use_last_error=True)
            create = kernel.CreateFileW
            create.argtypes = [
                wintypes.LPCWSTR,
                wintypes.DWORD,
                wintypes.DWORD,
                wintypes.LPVOID,
                wintypes.DWORD,
                wintypes.DWORD,
                wintypes.HANDLE,
            ]
            create.restype = wintypes.HANDLE
            # FILE_LIST_DIRECTORY、SHARE_READ|SHARE_WRITE、OPEN_EXISTING、BACKUP_SEMANTICS。
            # 不允许 SHARE_DELETE，保证从句柄取得真实路径后目录不能被替换。
            handle = create(os.fspath(path), 1, 3, None, 3, 0x02000000, None)
            if handle == wintypes.HANDLE(-1).value:
                raise ctypes.WinError(ctypes.get_last_error())
            try:
                return msvcrt.open_osfhandle(handle, os.O_RDONLY)
            except BaseException:
                close = kernel.CloseHandle
                close.argtypes = [wintypes.HANDLE]
                close(handle)
                raise
        raise self._not_native("open_directory")

    def scandir_target(self, descriptor: int) -> int | str:
        # Windows 的 ``os.scandir`` 不接受描述符；句柄挡住了删除与替换，按它的真实路径扫描即同一个目录。
        return str(self.canonical_path_of(descriptor))

    def regular_file_open_flags(self) -> int:
        if sys.platform == "win32":
            return os.O_RDONLY | os.O_BINARY
        raise self._not_native("regular_file_open_flags")

    def sync_directory(self, path: str | os.PathLike[str]) -> None:
        # Windows 不能以 ``os.open`` 打开目录，也就无从 fsync（CPython 文档 ``os.fsync``）；NTFS 的目录项由
        # 文件系统日志保证，不做是平台的常规行为，不是失败。
        return

    def is_directory_reparse_point(self, path: str | os.PathLike[str]) -> bool:
        if sys.platform == "win32":
            import stat

            try:
                attributes = os.lstat(path).st_file_attributes
            except OSError:
                return False
            return bool(attributes & stat.FILE_ATTRIBUTE_REPARSE_POINT) and bool(
                attributes & stat.FILE_ATTRIBUTE_DIRECTORY
            )
        raise self._not_native("is_directory_reparse_point")

    def detached_process_options(self) -> dict[str, Any]:
        return {"creationflags": _CREATE_NO_WINDOW}

    def kill_process_group(self, pid: int) -> None:
        if sys.platform == "win32":
            # ``os.kill`` 在 Windows 上即 TerminateProcess；进程已退出时报 OSError（句柄无效或拒绝访问）。
            with contextlib.suppress(OSError):
                os.kill(pid, signal.SIGTERM)
            return
        raise self._not_native("kill_process_group")

    def interrupt_main_thread(self) -> None:
        # Windows 的 SIGINT 处理会唤醒主线程的等待，投给本进程即可。
        if sys.platform == "win32":
            signal.raise_signal(signal.SIGINT)
            return
        raise self._not_native("interrupt_main_thread")

    def command_interpreter(self, environ: Mapping[str, str]) -> str | None:
        comspec = environ.get("COMSPEC", "").strip()
        if comspec:
            return comspec
        found = shutil.which("cmd.exe")
        return os.path.abspath(found) if found else None

    def login_shell(self) -> str | None:
        return None
