"""文件浏览的读取结果；磁盘是事实源，这些对象只用于一次读取或短期缓存。"""

from __future__ import annotations

import errno
import os
import stat
from dataclasses import dataclass, field
from pathlib import Path
from typing import Literal

from app.common.host_platform import HostPlatform
from app.models.enums.file_kind import FileKind


class FileConflictError(Exception):
    """分页或分段读取所依据的版本已失效，调用方应从头读取。"""


@dataclass(frozen=True)
class FileEntry:
    """目录树里的一项此刻是什么；``path`` 是界面看到的路径（工作区内相对根，本机为绝对路径），原样回填。

    「是什么」只由 :meth:`classify` 判定：一次 ``lstat`` 定存在与是否链接，链接再 ``stat`` 一次跟随，按 errno
    区分原因。目录列表、名称搜索与本机 ``entry`` 共用它，所以同一个原因在各处是同一句提示、同一种错误。
    目录链接是否指回祖先（成环）取决于在哪棵树里看，不在这里判，由遍历方经 ``AncestorChain`` 判定。
    """

    path: str
    name: str
    kind: Literal["directory", "file", "unavailable"]
    symlink: bool = False
    hint: str | None = None

    @classmethod
    def classify(cls, path: Path, display: str) -> FileEntry:
        """判定 ``path``：目录、文件，或带原因的不可用（失效链接、系统报告的链接环 ``ELOOP``、不是普通文件）。

        异常:
            FileNotFoundError: 路径本身不存在（失效的链接本身存在，返回不可用）。
            PermissionError: 无权查看路径本身或链接目标。
            OSError: 其他读不到元信息的原因。
        """

        link = os.lstat(path)
        linked = stat.S_ISLNK(link.st_mode) or HostPlatform.current().is_directory_reparse_point(path)
        try:
            target = os.stat(path) if linked else link
        except (FileNotFoundError, NotADirectoryError):
            return cls(display, path.name, "unavailable", linked, "链接已失效")
        except OSError as exc:
            if exc.errno == errno.ELOOP:
                return cls(display, path.name, "unavailable", linked, "链接形成循环")
            raise
        if stat.S_ISDIR(target.st_mode):
            return cls(display, path.name, "directory", linked)
        if stat.S_ISREG(target.st_mode):
            return cls(display, path.name, "file", linked)
        return cls(display, path.name, "unavailable", linked, "不是普通文件")

    @classmethod
    def listed(cls, path: Path, display: str) -> FileEntry:
        """列表里的一行：:meth:`classify` 的异常也收成不可用并保留名称，一项读不了不拖垮整个列表。"""

        try:
            return cls.classify(path, display)
        except FileNotFoundError:
            hint = "已不存在"
        except PermissionError:
            hint = "没有访问权限"
        except OSError:
            hint = "无法读取"
        return cls(display, path.name, "unavailable", False, hint)


@dataclass(frozen=True)
class DirectoryPage:
    path: str
    entries: list[FileEntry]
    next_cursor: str | None
    total: int
    hidden_count: int = 0


@dataclass(frozen=True)
class FileInfo:
    # 界面看到的路径：工作区文件是相对工作区根的 POSIX 路径，本机文件是规范化后的请求绝对路径（不解析链接）。
    path: str
    name: str
    size: int
    modified_ns: int
    version: str
    kind: FileKind
    mime: str
    encoding: str | None
    # 位图的原图尺寸（只读文件头）；资源接口可能返回缩小图，面板据此显示真实尺寸、判断是否缩小。
    # 非位图为 None；位图读不出（像素超出 Pillow 安全上限、文件头损坏）同样为 None，前端据此直接判为无法预览。
    width: int | None
    height: int | None
    # 操作系统能否出缩略图、快速查看（判定见 file_classification.system_preview）；前端据此决定是否向宿主要缩略图。
    system_preview: bool


@dataclass(frozen=True)
class TextPage:
    text: str
    offset: int
    next_offset: int | None
    size: int
    version: str
    encoding: str


@dataclass(frozen=True)
class SearchBatch:
    entries: list[FileEntry]
    skipped: int
    complete: bool
    skipped_reasons: dict[str, int] = field(default_factory=dict)
