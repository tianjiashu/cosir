"""search_content 模型工具适配层。"""

from __future__ import annotations

import time
from typing import Any

from app.core.tool.results.tool_cancelled import tool_cancelled
from app.core.tool.results.tool_error import tool_error
from app.core.tool.results.tool_success import tool_success
from app.core.tool.schemas import (
    TOOL_SEARCH_CONTENT,
    ToolDefinition,
    ToolExecutionContext,
    ToolObservation,
)
from app.core.tool.schemas.tool_grouping import TOOL_GROUP_SEARCH
from app.core.tool.tool_base import HandlerBase
from app.core.workflow.cancel.stop_cause import StopPhase
from app.tools.display.filesystem_display import (
    build_content_search_display_data,
)
from app.tools.file_system.facts.file_facts import FileFacts
from app.tools.file_system.facts.file_read import FileRead
from app.tools.file_system.path_resolver import PathResolver
from app.tools.tool_handler.file.search.content_engine import search_content
from app.tools.tool_handler.file.search.errors import (
    SearchCancelled,
    SearchPathNotFound,
    SearchPathUnreadable,
    SearchTimedOut,
)
from app.tools.tool_handler.file.search.ignore_matcher import IgnoredPaths
from app.tools.tool_handler.file.search.scope import SearchScope
from app.tools.tool_models.search_content_args import SearchContentArgs

SEARCH_CONTENT_DESCRIPTION = (
    "Search text inside one file or recursively inside a directory. The path can be a file "
    "or directory relative to the workspace. Use a regular expression in pattern; use "
    "file_glob to restrict directory searches to filenames such as '*.py'. Returns matching "
    "lines with file paths and line numbers. Use read_file when you already know the file "
    "and need its full contents. Use it to locate text you already know: tracing call sites "
    "and upstream/downstream usages to follow a code path. Do not use it for semantic or "
    "conceptual search over content you have not seen."
)


class SearchContentTool(HandlerBase):
    """只读搜索单文件或递归目录内容的模型工具。"""

    name = TOOL_SEARCH_CONTENT
    description = SEARCH_CONTENT_DESCRIPTION
    args_model = SearchContentArgs
    timeout_seconds = 5.0
    group = TOOL_GROUP_SEARCH

    def execute(
        self,
        pattern: str,
        path: str,
        execution_context: ToolExecutionContext,
        file_glob: str | None = None,
        limit: int = 50,
        offset: int = 0,
        context: int = 0,
    ) -> ToolObservation:
        """解析文件/目录 scope，执行内容搜索并收口为 ToolObservation。"""

        workspace_root = execution_context.workspace_root
        resolved_path, path_error = PathResolver(workspace_root).resolve_read_scope(path)
        if resolved_path is None:
            return tool_error(self.name, path_error, status_hint="搜索失败")
        try:
            scope = SearchScope.from_path(
                workspace_root,
                resolved_path,
                execution_context.session_id,
                time.monotonic() + self.timeout_seconds,
            )
            page = search_content(
                scope,
                pattern,
                file_glob=file_glob,
                context=context,
                limit=limit,
                offset=offset,
            )
        except SearchTimedOut:
            return tool_error(
                self.name,
                "content search exceeded its time limit. "
                "Narrow the path or file_glob and call search_content again.",
                status_hint="搜索超时",
            )
        except SearchCancelled as stopped:
            return tool_cancelled(self.name, reason=stopped.cause.describe(StopPhase.CUT_SHORT))
        except SearchPathNotFound as exc:
            return _path_error(self.name, str(exc))
        except SearchPathUnreadable as exc:
            return tool_error(
                self.name,
                f"could not search path: {exc}. " "Provide a readable file or directory path.",
            )

        content = _format_content(page.matches)
        if page.total_rows > offset + limit:
            content += (
                f"\n\n[Hint: Results truncated ({page.total_rows} total lines). "
                f"Use offset={offset + limit} to see more, or narrow the pattern or path.]"
            )
        if not content:
            # 空手而归时说清哪些没搜：被忽略规则挡掉的，与读不成文本的。
            unread = (
                f" {page.skipped_files} files were not searched (binary or a line too long)."
                if page.skipped_files
                else ""
            )
            content = "No matches found." + IgnoredPaths.note(page.ignored_paths) + unread
        reads = tuple(
            dict.fromkeys(
                FileRead(
                    path=row.source_path,
                    version=row.version,
                    lines=((row.line_number, row.line_number),),
                    total_lines=row.total_lines,
                )
                for row in page.matches
                if row.version is not None
            )
        )
        return tool_success(
            tool_name=self.name,
            content=content,
            facts=FileFacts(reads=reads).as_result() if reads else None,
            display_data=build_content_search_display_data(
                pattern=pattern,
                path=path,
                matches=page.matches,
                offset=offset,
                total_rows=page.total_rows,
                match_count=page.match_count,
            ),
        )

    def to_definition(self) -> ToolDefinition:
        """返回注册用的 search_content 定义；执行保持在线程内。"""

        return ToolDefinition(
            name=self.name,
            group=self.group,
            description=self.description,
            handler=self.execute,
            args_model=self.args_model,
        )


def build_search_content_definition() -> ToolDefinition:
    """构造 search_content 的注册定义。"""

    return SearchContentTool().to_definition()


def _format_content(matches: tuple[Any, ...]) -> str:
    """把结构化行结果格式化成模型可读正文。"""

    return "\n".join(
        f"{item.file_path}:{item.line_number}:{'>' if item.is_match else ' '}{item.content}"
        for item in matches
    )


def _path_error(tool_name: str, detail: str) -> ToolObservation:
    """构造统一的搜索路径错误。"""

    return tool_error(
        tool_name,
        f"could not search path: {detail}. "
        "Provide an existing file or directory path relative to the workspace.",
    )
