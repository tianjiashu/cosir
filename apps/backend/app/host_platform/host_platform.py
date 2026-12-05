"""宿主操作系统的事实：路径写法、文件句柄、目录同步、子进程脱离与系统 shell 的位置（唯一事实源）。

为什么集中：同一件事（「Windows 吗」「卷区分大小写吗」「目录能 fsync 吗」）曾在各处用 ``os.name`` /
``sys.platform`` / ``platform.system()`` 各写一份，口径不一（macOS 上有的按不区分大小写比较、有的不）；
测试也各自改全局 ``sys.platform`` 或替换模块来模拟平台。现在每个平台一个单例，业务模块只向它要事实，
测试用 ``tests/platform_marks`` 的夹具切换 :meth:`HostPlatform.current`（守卫 ``test_host_platform_guard``）。

只装操作系统本身的事实与机制，不装业务规则：拒哪些设备（``DeviceFiles``）、受保护路径怎样比较、支持哪些
shell 与 ``auto`` 指什么、沙箱放行哪些目标、数据根具体取哪个目录，都留在各自领域模块里、向这里问事实。

选平台：:meth:`current` 是业务代码唯一入口（测试可切换）；:meth:`of` 按 id 取某个平台，供要回答「在
那个平台上如何」的纯规则（如 Skill 导入问 Windows 的设备名）；:meth:`native` 是进程真实所在的平台，只给
测试用（跳过标记、定位本机构建产物）。打开句柄、取规范路径、同步目录、发信号与结束进程这类只在真实平台上
才能执行的机制，在别的平台实例上调用时抛 ``NotImplementedError``：夹具切到另一平台后只该走纯写法事实。
只读环境变量与固定位置的查询（:meth:`command_interpreter`）与返回参数的 :meth:`detached_process_options`
不在此列，任何宿主上都能问。
"""

from __future__ import annotations

import os
import sys
from abc import ABC, abstractmethod
from collections.abc import Mapping
from dataclasses import dataclass
from pathlib import Path
from typing import Any, ClassVar, Literal

PlatformId = Literal["darwin", "win32", "linux"]


@dataclass(frozen=True)
class AbsolutePathText:
    """一个本机绝对路径的规范写法，拆成锚点（盘符 / UNC 根，POSIX 为空）与其后的部分（以 ``/`` 开头）。

    分隔符一律 ``/``；与前端 ``LocalPath.text`` 同一写法。
    """

    anchor: str
    rest: str

    @property
    def text(self) -> str:
        return self.anchor + self.rest

    @property
    def is_root(self) -> bool:
        """是文件系统根本身（``/``、``C:/``、``//server/share``）。"""

        return self.rest.strip("/") == ""


class HostPlatform(ABC):
    """一个操作系统；每个平台一个实例，经 :meth:`current` / :meth:`of` 取得，不在别处构造。"""

    id: ClassVar[PlatformId]
    # 给模型与用户看的操作系统名（系统提示词的运行期事实）。
    display_name: ClassVar[str]
    windows: ClassVar[bool]
    # 路径分隔符，首个是系统规范写法；``~`` 展开等按「开头的 ``~`` 后跟分隔符」判断时用。
    separators: ClassVar[tuple[str, ...]]
    # 默认卷是否区分大小写：macOS（APFS 默认）与 Windows（NTFS）不区分，Linux 区分。
    case_sensitive: ClassVar[bool]
    # 可执行文件名的后缀（Windows 为 ``.exe``）。
    executable_suffix: ClassVar[str]
    # 整棵都是伪文件的树（含树根）；只有 POSIX 有这些挂载点。
    pseudo_file_tree_roots: ClassVar[tuple[str, ...]]
    # 宿主没注入 ``CODING_AGENT_DATA_DIR``（绕过宿主直跑后端）时，数据根能否回落到用户主目录：macOS 与
    # Windows 的主目录稳定且归本用户；Linux 不回落，由 ``system_cosir`` 报错要求显式设置。
    data_root_in_home: ClassVar[bool]
    # Terminal Worker 在本平台的 OS 沙箱能否按目标放行本机通信（``TerminalSandboxGrants``）：只有 macOS
    # Seatbelt 写得出 Mach 服务、socket、回环与 Apple Events 的放行；Linux seccomp 不能按路径放行 socket，
    # Windows 没有限制模式。与 Rust ``sandbox::<平台>::GRANTS_ENFORCEABLE`` 一致（跨语言契约测试守着）。
    sandbox_grants_enforceable: ClassVar[bool]
    # 不提权的沙箱命令是否有沙箱私有的回环（起服务、连本地端口，碰不到宿主回环）：只有 Linux，Worker 用
    # bwrap 把命令放进新网络命名空间；macOS 的回环就是宿主的，按用户放行开放。与 Rust
    # ``sandbox::<平台>::PRIVATE_LOOPBACK`` 一致（跨语言契约测试守着）。
    sandbox_private_loopback: ClassVar[bool]

    _platforms: ClassVar[dict[str, HostPlatform]] = {}
    _current: ClassVar[HostPlatform]
    _native: ClassVar[HostPlatform]

    @classmethod
    def install(cls, *platforms: HostPlatform) -> None:
        """登记各平台单例并按进程真实平台选定 :meth:`current`；只由包的 ``__init__`` 调用一次。"""

        cls._platforms = {platform.id: platform for platform in platforms}
        cls._native = cls.of(sys.platform)
        cls._current = cls._native

    @classmethod
    def current(cls) -> HostPlatform:
        """业务代码看到的宿主平台；测试经 ``use_platform`` 夹具切换。"""

        return cls._current

    @classmethod
    def native(cls) -> HostPlatform:
        """进程真实所在的平台，不随夹具切换；只给测试的跳过标记用。"""

        return cls._native

    @classmethod
    def of(cls, platform_id: str) -> HostPlatform:
        """按 ``sys.platform`` 形态的 id 取平台；未知平台（FreeBSD、Cygwin 等）一律按 Linux 处理。"""

        return cls._platforms.get(platform_id) or cls._platforms["linux"]

    def fold_case(self, text: str) -> str:
        """按默认卷的大小写规则折叠，用于「两个写法是否同一个位置」的字符串比较。"""

        return text if self.case_sensitive else text.casefold()

    def _not_native(self, operation: str) -> NotImplementedError:
        return NotImplementedError(f"{operation} 只能在真实的 {self.display_name} 上执行")

    @abstractmethod
    def absolute_path(self, raw: str) -> AbsolutePathText:
        """本机绝对路径的规范写法（``normpath``、分隔符 ``/``；Windows 盘符大写、UNC 根 ``//server/share``）。

        纯字符串运算，不碰文件系统。

        异常:
            ValueError: 不是本平台的绝对路径（Windows 上不带盘符的 ``\\x`` 指「当前驱动器」，同样拒绝）。
        """

    @abstractmethod
    def canonical_path(self, path: str | os.PathLike[str]) -> Path:
        """已存在对象在系统看来的路径（大小写取磁盘上的、firmlink 与链接都已解开），只用于显示与记录。

        异常:
            OSError: 对象不存在或无法打开（macOS 上目录需要读权限）。
        """

    @abstractmethod
    def canonical_path_of(self, descriptor: int) -> Path:
        """从操作系统查询已打开对象的位置，不再沿用户提供的链接重新寻址。"""

    @abstractmethod
    def open_directory(self, path: str | os.PathLike[str]) -> int:
        """打开目录得到文件描述符（调用方 ``os.close``）；打开期间目录不能被替换成别的对象。"""

    @abstractmethod
    def scandir_target(self, descriptor: int) -> int | str:
        """``os.scandir`` 枚举已打开目录时应传入的参数（POSIX 直接用描述符，Windows 只能按真实路径）。"""

    @abstractmethod
    def regular_file_open_flags(self) -> int:
        """只读打开文件内容的 ``os.open`` 标志：POSIX 非阻塞（FIFO 不挂死线程），Windows 二进制。"""

    @abstractmethod
    def sync_directory(self, path: str | os.PathLike[str]) -> None:
        """把目录项（替换、删除）持久化到磁盘；平台不支持对目录 fsync 时什么也不做。

        异常:
            OSError: 打开或同步失败（调用方决定这是否算失败；内容本身已落盘时通常只记日志）。
        """

    @abstractmethod
    def is_directory_reparse_point(self, path: str | os.PathLike[str]) -> bool:
        """目录项是否是 Windows 的目录 reparse point（junction、目录符号链接、挂载点）。

        只认目录：文件型 reparse point 多是 OneDrive 占位、去重存储这类对用户就是普通文件的东西，
        当成链接会把它们从搜索与浏览里藏掉。POSIX 没有这个概念（符号链接由 ``is_symlink`` 判定），恒为否；
        ``lstat`` 失败也为否。
        """

    @abstractmethod
    def detached_process_options(self) -> dict[str, Any]:
        """让子进程脱离后端的 ``subprocess.Popen`` 关键字参数。

        POSIX：自成会话（宿主强杀后端整个进程组时不被连带）；Windows：不弹控制台窗口。
        """

    @abstractmethod
    def kill_process_group(self, pid: int) -> None:
        """强杀以 :meth:`detached_process_options` 拉起的进程；进程已经不在时什么也不做。

        POSIX：对它自成的进程组发 ``SIGKILL``，连同它拉起、仍在组里的后代（自行换了会话的后代不在其中）。
        Windows 没有进程组，只结束这个进程本身；要连后代一起收尾的调用方用 Job Object（Terminal Worker）。
        """

    @abstractmethod
    def interrupt_main_thread(self) -> None:
        """从任意线程把 SIGINT 投给主线程，让服务立即进入优雅关闭。"""

    @abstractmethod
    def command_interpreter(self, environ: Mapping[str, str]) -> str | None:
        """系统声明的命令解释器：Windows ``COMSPEC``（缺省查 ``cmd.exe``），POSIX ``/bin/sh``；没有时为 None。"""

    @abstractmethod
    def login_shell(self) -> str | None:
        """账户数据库里当前用户的登录 shell；平台没有账户数据库（Windows）或未登记时为 None。"""


__all__ = ["AbsolutePathText", "HostPlatform", "PlatformId"]
