"""把用户路径解析成可供搜索 engine 消费的文件或目录范围。"""

from __future__ import annotations

import fnmatch
import time
from collections.abc import Iterator
from dataclasses import dataclass
from pathlib import Path
from typing import Literal

from app.core.workflow.cancel.run_cancellation_registry import cancellation_registry
from app.core.workflow.cancel.stop_cause import StopCause
from app.tools.tool_handler.file.search.errors import (
    SearchCancelled,
    SearchPathNotFound,
    SearchPathUnreadable,
    SearchTimedOut,
)
from app.tools.tool_handler.file.search.file_walker import iter_files
from app.tools.tool_handler.file.search.ignore_matcher import CountingIgnoreMatcher, IgnoredPaths
from app.tools.tool_handler.file.search.ignore_rules import load_search_ignore_rules

ScopeKind = Literal["file", "directory"]


@dataclass(frozen=True)
class SearchScope:
    """统一表示单文件或递归目录搜索范围。

    ``path`` 是已经通过 PathResolver 安全解析的绝对路径。目录 scope 递归遍历，
    文件 scope 只产生自身一个 candidate；engine 不需要再次判断路径类型。
    handler 必须提供所属 Session（取消信号按 Session 记录）和基于 monotonic 的绝对截止
    时间；遍历与内容处理共用此预算。
    """

    workspace_root: Path
    path: Path
    kind: ScopeKind
    session_id: int
    deadline: float

    @classmethod
    def from_path(
        cls, workspace_root: Path, path: Path, session_id: int, deadline: float
    ) -> SearchScope:
        """从已解析路径创建 scope，并拒绝不存在或不可搜索的目录项。"""

        try:
            if path.is_file():
                return cls(workspace_root, path, "file", session_id, deadline)
            if path.is_dir():
                return cls(workspace_root, path, "directory", session_id, deadline)
            exists = path.exists()
        except OSError as exc:
            reason = (exc.strerror or str(exc)).lower()
            raise SearchPathUnreadable(f"{path}: {reason}") from exc
        if exists:
            raise SearchPathNotFound(f"{path}: not a file or directory")
        raise SearchPathNotFound(f"{path}: no such file or directory")

    def check_cancel_and_timeout(self) -> None:
        """检查 scope 是否已被取消或超时。"""

        reason = cancellation_registry.reason(self.session_id)
        if reason is not None:
            raise SearchCancelled(StopCause.of_session(reason))
        if time.monotonic() >= self.deadline:
            raise SearchTimedOut("search timed out")

    def iter_files(self, ignored: IgnoredPaths, file_glob: str | None = None) -> Iterator[Path]:
        """产生 scope 内候选文件，不做内容读取。

        目录 scope 按当前 workspace 的 ``.cosir/.fileignore`` 与根 ``.gitignore`` 合并规则跳过
        目录/文件（两者均为标准 gitignore 语义）；规则在每次调用时重新读取，因此用户改动规则无需重启
        即可生效。文件 scope 不遍历目录，规则不参与。

        参数:
            ignored: 被忽略规则挡掉的路径记在这里（调用方据此在空结果时提示）。
            file_glob: 可选文件名 glob；None 表示不过滤。

        返回:
            候选文件路径生成器（不保证顺序）。

        异常:
            SearchCancelled / SearchTimedOut: 即使没有候选文件也检查中断，并向 handler 传播。
            规则文件读取失败由 ``load_search_ignore_rules`` 内部降级为不额外忽略。

        副作用:
            ``load_search_ignore_rules`` 可能创建缺失的 ``<workspace>/.cosir/.fileignore``；
            目录遍历本身只读。
        """

        self.check_cancel_and_timeout()
        if self.kind == "file":
            if file_glob is None or fnmatch.fnmatchcase(self.path.name, file_glob):
                yield self.path
        else:
            yield from iter_files(
                self.path,
                file_glob,
                rules=CountingIgnoreMatcher(load_search_ignore_rules(self.workspace_root), ignored),
                check_interrupt=self.check_cancel_and_timeout,
            )
        self.check_cancel_and_timeout()

    def display_path(self, file_path: Path) -> str:
        """生成稳定的模型可用路径；workspace 内统一使用 workspace-relative。"""

        try:
            return str(file_path.relative_to(self.workspace_root)).replace("\\", "/")
        except ValueError:
            return str(file_path).replace("\\", "/")
