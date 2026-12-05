"""设备与伪文件：读写文件内容时不得打开的系统设备、管道、套接字与伪文件树（唯一事实源）。

为什么拦：``/dev/zero``、``/dev/urandom`` 读不到头，``/dev/tty``、FIFO 会挂住或抢终端，``/proc/<pid>/environ``
是别的进程的环境变量；Windows 的 ``NUL``、``CON``、``COM1`` 在任意目录下、带任意扩展名都指向设备。

判定按运行平台分两种实现（:meth:`DeviceFiles.current` 按 ``HostPlatform.current()`` 选），因为两边「怎样才算
设备」的事实来源不同：

- POSIX 按文件类型：``stat``（跟随链接）后拒字符 / 块设备、FIFO、套接字；伪文件树（``HostPlatform``
  的 ``pseudo_file_tree_roots``：``/proc``、``/sys``、``/dev``）整棵按路径拒（Linux 的 ``/proc/self/environ``
  是普通文件，类型挡不住）。不看名字：``aux.c``、``con.txt``、名为 ``nul`` 的目录在 POSIX 上都是普通文件。
  ``stat`` 与 ``realpath`` 不打开文件，判定本身没有副作用。
- Windows 按写法、在 ``realpath`` / ``stat`` 之前判（它们会打开目标，打开 ``COM1`` 本身就可能有副作用）：只看
  最后一段是不是设备名（名字规则是操作系统事实，在 ``WindowsPlatform.is_device_name``），拒 ``\\\\.\\``、
  ``\\\\?\\`` 下除盘符路径与 UNC 之外的命名空间（管道、``GLOBALROOT``、``PhysicalDrive`` 等）。祖先段不判：
  现代 Windows 上设备名只在最后一段生效。

打开之后（界面读取的 ``regular_file``）三平台统一用 :meth:`DeviceFiles.rejects_opened`：句柄必须是普通文件，
句柄的规范路径不在伪文件树里，挡住检查之后、打开之前被换掉的链接。

消费方：Agent 的文件工具（``PathResolver`` 的读写入口）、界面的文件读取（工作区文件与本机文件接口）与文件浏览器的
名称搜索（不进伪文件树，``file_browser/search/name_search``）。界面读取
只守这一条：受保护路径与工作区范围是 Agent 的规则（``PathResolver``）。
"""

from __future__ import annotations

import os
import re
import stat
from abc import ABC, abstractmethod

from app.common.host_platform import HostPlatform
from app.common.host_platform import WindowsPlatform


class DeviceFiles(ABC):
    """「打开这个路径会不会碰到设备或伪文件」的判定；按运行平台取实现。"""

    @staticmethod
    def current() -> DeviceFiles:
        """当前平台的判定；测试经 ``use_platform`` 夹具或直接构造具体实现来覆盖另一个平台。"""

        return WindowsDeviceFiles() if HostPlatform.current().windows else PosixDeviceFiles()

    @abstractmethod
    def reaches_device(self, path: str | os.PathLike[str]) -> bool:
        """打开 ``path`` 是否会碰到设备或伪文件。

        ``path`` 传打开时会用的写法（绝对路径，不必先解析链接：Windows 不能先解析，POSIX 自己跟随）。
        路径不存在（写新文件）或无权查看时不算设备：打开处会以真实原因失败。
        """

    @classmethod
    def rejects_opened(cls, descriptor: int) -> bool:
        """已打开的句柄不是普通文件，或它的规范路径落在伪文件树里。"""

        if not stat.S_ISREG(os.fstat(descriptor).st_mode):
            return True
        return cls._in_pseudo_tree(os.fspath(HostPlatform.current().canonical_path_of(descriptor)))

    @staticmethod
    def _in_pseudo_tree(path: str) -> bool:
        # 小写比较（三平台一律）：macOS 默认卷不区分大小写，``/DEV/null`` 也是那个设备；Linux 上多拒一个
        # 大小写变体的路径无害。
        normalized = path.replace("\\", "/").lower().rstrip("/")
        return any(
            normalized == root or normalized.startswith(f"{root}/")
            for root in HostPlatform.current().pseudo_file_tree_roots
        )


class PosixDeviceFiles(DeviceFiles):
    """macOS / Linux：按伪文件树路径与文件类型判定。"""

    def reaches_device(self, path: str | os.PathLike[str]) -> bool:
        raw = os.fspath(path)
        # 原始写法与解析后的目标都看：``/proc/self/root/...`` 解析后离开了 /proc，链接则可能从别处指进来。
        if self._in_pseudo_tree(os.path.normpath(raw)) or self._in_pseudo_tree(os.path.realpath(raw)):
            return True
        try:
            mode = os.stat(raw).st_mode
        except OSError:
            return False
        return (
            stat.S_ISCHR(mode) or stat.S_ISBLK(mode) or stat.S_ISFIFO(mode) or stat.S_ISSOCK(mode)
        )


class WindowsDeviceFiles(DeviceFiles):
    """Windows：只按写法判定，不碰文件系统。"""

    # ``\\.\``、``\\?\``（含 NT 写法 ``\??\``）之后允许的只有盘符路径与 UNC 共享；裸盘符 ``\\.\C:`` 是卷设备本身。
    _NAMESPACE_PREFIX = re.compile(r"^(?:\\\\[.?]\\|\\\?\?\\)")
    _NAMESPACE_FILE_PATH = re.compile(r"^(?:[A-Za-z]:|UNC\\[^\\]+\\[^\\]+)\\", re.IGNORECASE)

    def reaches_device(self, path: str | os.PathLike[str]) -> bool:
        normalized = os.fspath(path).replace("/", "\\")
        prefix = self._NAMESPACE_PREFIX.match(normalized)
        if prefix and not self._NAMESPACE_FILE_PATH.match(normalized[prefix.end() :]):
            return True
        return WindowsPlatform.is_device_name(normalized.rstrip("\\").rsplit("\\", 1)[-1])
