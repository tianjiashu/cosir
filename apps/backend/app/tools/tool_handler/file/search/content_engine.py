"""结构化内容搜索 engine。"""

from __future__ import annotations

import os
from pathlib import Path

from app.common.linear_regex import LinearRegex
from app.tools.file_system.facts.file_version import FileVersion
from app.tools.tool_handler.file.search.ignore_matcher import IgnoredPaths
from app.tools.tool_handler.file.search.result import ContentSearchPage, SearchMatch
from app.tools.tool_handler.file.search.scope import SearchScope

MAX_SEARCH_LINE_BYTES = 1024 * 1024


def search_content(
    scope: SearchScope,
    pattern: str,
    *,
    file_glob: str | None = None,
    context: int = 0,
    limit: int = 50,
    offset: int = 0,
) -> ContentSearchPage:
    """在文件或目录 scope 中搜索正则，并返回结构化分页结果。

    不负责路径安全、ToolObservation 或模型文本格式化。不可读/二进制文件会被跳过，
    超时通过异常交给 handler 转换为统一工具状态。
    """

    # 合法性已在参数边界按同一引擎校验（SearchContentArgs.pattern）。
    regex = LinearRegex.compile(pattern)

    rows: list[SearchMatch] = []
    match_count = 0
    scanned_files = 0
    skipped_files = 0

    ignored = IgnoredPaths()
    for file_path in scope.iter_files(ignored, file_glob):
        scope.check_cancel_and_timeout()
        try:
            read = _read_lines(file_path, scope)
        except (OSError, UnicodeDecodeError):
            skipped_files += 1
            continue
        if read is None:
            skipped_files += 1
            continue

        lines, version = read
        scanned_files += 1
        hits: list[int] = []
        for index, line in enumerate(lines, start=1):
            scope.check_cancel_and_timeout()
            if regex.search(line):
                hits.append(index)
        if not hits:
            continue
        match_count += len(hits)
        hit_set = set(hits)
        for hit_line in hits:
            start = max(1, hit_line - context)
            end = min(len(lines), hit_line + context)
            for line_number in range(start, end + 1):
                rows.append(
                    SearchMatch(
                        file_path=scope.display_path(file_path),
                        line_number=line_number,
                        content=lines[line_number - 1],
                        is_match=line_number in hit_set,
                        source_path=str(file_path),
                        version=version,
                        total_lines=len(lines),
                    )
                )

    page = tuple(rows[offset : offset + limit])
    return ContentSearchPage(
        matches=page,
        total_rows=len(rows),
        match_count=match_count,
        scanned_files=scanned_files,
        skipped_files=skipped_files,
        ignored_paths=ignored.count,
    )


def _read_lines(
    file_path: Path,
    scope: SearchScope,
) -> tuple[list[str], FileVersion | None] | None:
    """按行读取 UTF-8 文本；二进制或超长单行返回 None。"""

    with file_path.open("rb") as file:
        version = FileVersion.from_stat(os.fstat(file.fileno()))
        sample = file.read(4096)
        if b"\x00" in sample:
            return None
        file.seek(0)
        lines: list[str] = []
        for raw_line in file:
            scope.check_cancel_and_timeout()
            if len(raw_line) > MAX_SEARCH_LINE_BYTES:
                return None
            line = raw_line.decode("utf-8", errors="strict")
            if line.endswith("\n"):
                line = line[:-1]
            if line.endswith("\r"):
                line = line[:-1]
            lines.append(line)
        return lines, version if FileVersion.of(file_path) == version else None
