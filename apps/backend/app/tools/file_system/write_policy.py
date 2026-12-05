"""文件工具的写前检查（先读、读全文、版本未变），以及写入期间对目标的占用：两个文件工具不会同时改同一处。

终端对文件系统不透明，不参与检查与占用，写入范围只由 OS 沙箱划定。
"""

from __future__ import annotations

import os
from collections.abc import Iterator, Sequence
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
    path: Path
    action: Literal["create", "modify"]
    version: FileVersion | None
    whole: bool = False


class WriteRefused(ValueError):
    """写入前的拒绝原因，附带可供工具卡片展示的提示。"""

    def __init__(self, message: str, hint: str) -> None:
        super().__init__(message)
        self.hint = hint


class FileWritePolicy:
    def __init__(self) -> None:
        self._lock = Lock()
        self._active: dict[object, tuple[WriteTarget, ...]] = {}

    @contextmanager
    def reserve(
        self,
        targets: Sequence[WriteTarget],
        context: ToolExecutionContext,
    ) -> Iterator[None]:
        """按这次调用可用的读取证据一次性校验并占用全部目标，直到写入收尾。"""
        knowledge = FileKnowledge.of(context)
        lease = object()
        with self._lock:
            for target in targets:
                self._check(target, knowledge, context)
            if targets:
                self._active[lease] = tuple(targets)
        try:
            yield
        finally:
            if targets:
                with self._lock:
                    del self._active[lease]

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
        call_id = context.tool_call_id
        path = target.path
        version = FileVersion.of(path)
        hint = "文件已变化"
        # 每条都是完整的一句：先说发生了什么、路径在句中，再给下一步。路径放句首时模型要读完一长串路径才知道
        # 是什么错；「读」一律指 read_file，终端输出不算（已读资格只从 read_file 的结果折叠）。
        reread = (
            "Read it with read_file (terminal output does not count), wait for the result, then make "
            "the change again."
        )
        if target.action == "create" and self._occupied(path):
            reason = f"{path} appeared while this call was creating it. {reread}"
        elif version != target.version:
            reason = f"{path} changed while this call was preparing to write it. {reread}"
        elif any(
            self._overlaps(target, active) for batch in self._active.values() for active in batch
        ):
            reason, hint = (
                f"Another tool call is modifying {path}. Wait for it to finish or stop it.",
                "正在修改",
            )
        elif version is not None and target.action != "create" and not knowledge.has_read(version):
            changed = knowledge.previous(path, version)
            if changed:
                reason = (
                    f"{path} changed after you last read it "
                    f"({self._writer_of(path, version, context)}). {reread}"
                )
            else:
                reason = f"You have not read {path} in this conversation. {reread}"
            hint = "文件已变化" if changed else "需先读取"
        elif version is not None and target.whole and not knowledge.has_read_whole(version):
            reason, hint = f"Read all of {path} with read_file before replacing it.", "需读全文"
        else:
            return
        log.info(
            "file_write_refused",
            extra={
                "msg": "文件写入被拒",
                "data": {"tool_call_id": call_id, "path": str(path), "reason": reason},
            },
        )
        raise WriteRefused(reason, hint)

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
