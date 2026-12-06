"""workspace ``.fileignore`` 配置 service。

本 service 只负责规则文件的安全读写和保存前校验；搜索运行时仍由
``load_search_ignore_rules`` 每次调用时解析，不在这里维护匹配器缓存。
"""

from __future__ import annotations

from dataclasses import dataclass
from pathlib import Path

from app.common.config.logging.logger import log
from app.common.path.workspace_cosir import workspace_cosir_dir
from app.service.configuration import file_store
from app.tools.tool_handler.file.search.gitignore_rules import (
    GitWildmatchRules,
    valid_rule_lines,
)
from app.tools.tool_handler.file.search.ignore_rules import (
    FILEIGNORE_MAX_FILE_BYTES,
    FILEIGNORE_MAX_RULES,
    ignore_file_path,
)


class WorkspaceFileIgnoreConfigurationError(ValueError):
    """workspace .fileignore 内容不满足配置中心写入契约。"""


@dataclass(frozen=True)
class WorkspaceFileIgnoreDocument:
    """workspace 忽略规则正文及校验元数据。"""

    content: str
    revision: str | None
    path: Path
    exists: bool
    rule_count: int
    max_rules: int


class WorkspaceFileIgnoreConfigurationService:
    """读取和更新 workspace ``.cosir/.fileignore``，不缓存搜索匹配器。"""

    def __init__(self, workspace_root: str | Path) -> None:
        """绑定 workspace 根目录和固定规则文件路径。"""

        self.root = Path(workspace_root)
        self.cosir_dir = workspace_cosir_dir(self.root)
        self.path = ignore_file_path(self.root)

    def read(self) -> WorkspaceFileIgnoreDocument:
        """读取规则文件；缺失时返回空正文但不创建文件。"""

        if not self.path.exists():
            return self._document("", revision=None, exists=False)
        text = file_store.read_revised_text(self.path, root=self.cosir_dir)
        return self._document(text.content, revision=text.revision, exists=True)

    def update(self, content: str, *, base_revision: str | None) -> WorkspaceFileIgnoreDocument:
        """校验标准 gitignore 语法、大小和规则数后，以 ``base_revision`` 为前置条件原子写入规则文件。

        异常:
            ConfigurationRevisionConflict: 文件在读取之后被别处改过。
        """

        self._validate(content)
        revision = file_store.write_text_if_revision(
            self.path, content, root=self.cosir_dir, base_revision=base_revision
        )
        log.info(
            "configuration_workspace_fileignore_written",
            extra={
                "msg": "workspace .fileignore 配置已保存",
                "data": {
                    "workspace_root": str(self.root),
                    "rule_count": len(valid_rule_lines(content)),
                },
            },
        )
        return self._document(content, revision=revision, exists=True)

    def _document(
        self, content: str, *, revision: str | None, exists: bool
    ) -> WorkspaceFileIgnoreDocument:
        """把规则正文投影为配置文档，不改变正文。"""

        return WorkspaceFileIgnoreDocument(
            content=content,
            revision=revision,
            path=self.path,
            exists=exists,
            rule_count=len(valid_rule_lines(content)),
            max_rules=FILEIGNORE_MAX_RULES,
        )

    @staticmethod
    def _validate(content: str) -> None:
        """验证规则文件的大小、行数和 gitwildmatch 语法。"""

        if len(content) > FILEIGNORE_MAX_FILE_BYTES:
            raise WorkspaceFileIgnoreConfigurationError(
                f".fileignore 文件超过大小限制: {len(content)} > {FILEIGNORE_MAX_FILE_BYTES}"
            )
        lines = valid_rule_lines(content)
        if len(lines) > FILEIGNORE_MAX_RULES:
            raise WorkspaceFileIgnoreConfigurationError(
                f".fileignore 规则超过数量限制: {len(lines)} > {FILEIGNORE_MAX_RULES}"
            )
        try:
            GitWildmatchRules.from_lines(lines)
        except Exception as exc:
            raise WorkspaceFileIgnoreConfigurationError(
                f".fileignore 含无效 gitignore 规则: {type(exc).__name__}"
            ) from exc
