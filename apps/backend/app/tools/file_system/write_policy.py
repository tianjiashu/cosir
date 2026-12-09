"""文件工具的写前检查（先读、读全文、版本未变），以及写入期间对目标的占用：两个文件工具不会同时改同一处。

终端写入不参与检查与占用，写入范围只由 OS 沙箱划定；终端输出只在逐字显示了文件当前行时交出读取证据
（``reads_in_output``），与 ``read_file`` 一样经 ``knowledge`` 折叠，这里不区分来源。
"""

from __future__ import annotations

import os
from collections.abc import Iterator
from contextlib import contextmanager
from dataclasses import dataclass
from pathlib import Path
from threading import Lock
from typing import Literal

from app.common.config.logging.logger import log
from app.core.tool.schemas import ToolExecutionContext
from app.tools.file_system.facts.file_version import FileVersion
from app.tools.file_system.knowledge import FileKnowledge
from app.tools.file_system.write_attribution import FileWriter, write_attribution
from app.tools.tool_handler.terminal.command_results import command_results


@dataclass(frozen=True)
class WriteTarget:
    """一次写入的目标与意图。

    ``action`` 是这次写入打算怎么动这个文件，写前检查据它定严格程度：

    - ``create``：文件还不该存在；
    - ``replace``：整体替换已有内容（``write_file`` 覆盖已存在的文件），要求模型读过全文；
    - ``modify``：局部修改（``edit_file``），读过这一版即可。

    与 ``FileMutation.operation``（写入**结果**是新建还是修改）不是一回事：整体替换的结果
    也是「修改」，两者不能互相代入。
    """

    path: Path
    action: Literal["create", "replace", "modify"]
    version: FileVersion | None


class WriteRefused(ValueError):
    """写入前的拒绝原因：消息是给模型的完整一句（发生了什么、下一步）。"""


class FileWritePolicy:
    # 下一步首推 read_file：终端输出只在逐字、未截断地显示了当前行时才认（``reads_in_output`` 宁漏勿错），
    # 模型据「终端也算」去 cat 很可能又认不出，所以把条件说全、别让它反复试。
    _reread = (
        "Read it with read_file (terminal output counts only if it showed the file's current lines "
        "verbatim and untruncated), wait for the result, then make the change again."
    )

    def __init__(self) -> None:
        self._lock = Lock()
        self._active: dict[object, WriteTarget] = {}

    @contextmanager
    def reserve(self, target: WriteTarget, context: ToolExecutionContext) -> Iterator[None]:
        """按这次调用可用的读取证据校验并占用目标，直到写入收尾；被拒时抛 :class:`WriteRefused`。"""
        knowledge = FileKnowledge.of(context)
        lease = object()
        with self._lock:
            self._check(target, knowledge, context)
            self._active[lease] = target
        try:
            yield
        finally:
            with self._lock:
                del self._active[lease]

    def confirm_read(self, target: WriteTarget, read: FileVersion | None, context: ToolExecutionContext) -> None:
        """占用期间读到的内容须仍是检查过的那一版，否则拒绝（抛 :class:`WriteRefused`）。

        占用只挡文件工具，终端与其他进程照样能在检查之后改它；写入方基于读到的内容拼新文件
        （``edit_file``），读到的已不是检查过的那一版，写回就会覆盖别人的改动。``read`` 为 ``None`` 表示读的
        过程中文件变了（``FileLines.read``）。
        """

        if read is not None and read == target.version:
            return
        self._refuse(target.path, self._changed_while_preparing(target.path), context)

    @staticmethod
    def _occupied(path: Path) -> bool:
        """路径上已经有东西（失效的链接也算）。``lstat`` 的其他失败（如没有权限）上浮，由写工具作为 ``OSError``
        交给模型；``Path.exists`` 会把它们抛成工具崩溃。"""

        try:
            os.lstat(path)
        except FileNotFoundError:
            return False
        return True

    def _check(self, target: WriteTarget, knowledge: FileKnowledge, context: ToolExecutionContext) -> None:
        path = target.path
        version = FileVersion.of(path)
        # 每条都是完整的一句：先说发生了什么、路径在句中，再给下一步。路径放句首时模型要读完一长串路径才知道
        # 是什么错。
        reread = self._reread
        if target.action == "create" and self._occupied(path):
            reason = f"{path} appeared while this call was creating it. {reread}"
        elif version != target.version:
            reason = self._changed_while_preparing(path)
        elif any(self._overlaps(target, active) for active in self._active.values()):
            reason = f"Another tool call is modifying {path}. Wait for it to finish or stop it."
        elif version is not None and target.action != "create" and not knowledge.has_read(version):
            changed = knowledge.previous(path, version)
            if changed:
                reason = (
                    f"{path} changed after you last read it "
                    f"({self._writer_of(path, version, context)}). {reread}"
                )
            else:
                reason = f"You have not read {path} in this conversation. {reread}"
        elif version is not None and target.action == "replace" and not knowledge.has_read_whole(version):
            reason = f"Read all of {path} with read_file before replacing it."
        else:
            return
        self._refuse(path, reason, context)

    @classmethod
    def _changed_while_preparing(cls, path: Path) -> str:
        return f"{path} changed while this call was preparing to write it. {cls._reread}"

    @staticmethod
    def _refuse(path: Path, reason: str, context: ToolExecutionContext) -> None:
        log.info(
            "file_write_refused",
            extra={
                "msg": "文件写入被拒",
                "data": {"tool_call_id": context.tool_call_id, "path": str(path), "reason": reason},
            },
        )
        raise WriteRefused(reason)

    @staticmethod
    def _writer_of(path: Path, version: FileVersion, context: ToolExecutionContext) -> str:
        """读后被改过的文件是谁改的：模型据此决定是重读接着改，还是先弄清谁在同时改它。"""
        return FileWriter.describe(
            write_attribution.writer_of(path, version),
            reader_session_id=context.session_id,
            running=bool(command_results.pending(context.session_id)),
        )

    @staticmethod
    def _overlaps(left: WriteTarget, right: WriteTarget) -> bool:
        if (
            left.path == right.path
            or left.path in right.path.parents
            or right.path in left.path.parents
        ):
            return True
        return (
            left.version is not None
            and right.version is not None
            and left.version.identity == right.version.identity
        )


file_write_policy = FileWritePolicy()
