"""文件读取、搜索、目录工具的 UI 展示数据构造。

只把已完成的结果投影为客户端数据；不执行文件系统操作，也不构造模型可见的正文或错误诊断。
"""

from collections.abc import Iterable
from typing import Any

_SEARCH_LINE_DISPLAY_LIMIT = 240


def build_read_file_display_data(
    path: str,
    *,
    start_line: int,
    end_line: int | str | None,
    file_size: int,
) -> dict[str, Any]:
    """``read_file`` 读到文本时的展示数据。

    ``end_line`` 使用 ``"END"`` 表示已经读到文件行尾。一页没读完（到了 limit 或字符预算）不另加
    提示：行范围已经说明读到了哪里。
    """

    return {
        "kind": "read-file-meta",
        "path": path,
        "line_range": {"start": start_line, "end": end_line},
        "file_size": file_size,
    }


def build_read_image_display_data(
    path: str, *, asset_id: str, width: int, height: int, region: dict[str, int] | None
) -> dict[str, Any]:
    """``read_file`` 读到图片时的展示数据：附件 asset id、规范化后的尺寸（即模型看到的尺寸），只看了一块时
    带上那一块在原图上的位置（``x`` / ``y`` / ``width`` / ``height``），整张为 ``None``。"""

    return {
        "kind": "image-read",
        "path": path,
        "asset_id": asset_id,
        "width": width,
        "height": height,
        "region": region,
    }


def build_file_search_display_data(
    *,
    pattern: str,
    path: str,
    files: Iterable[str],
    offset: int,
    match_count: int,
) -> dict[str, Any]:
    """构造 find_files 的有界文件列表展示数据（条数受 ``limit`` 上限约束）。

    ``page`` 只说这一页从哪开始、总共多少：卡片据此说明「第几到第几条 · 共多少」，下一页由模型翻。
    """

    return {
        "kind": "file-list",
        "files": [{"path": item} for item in files],
        "pattern": pattern,
        "path": path,
        "page": {"offset": offset, "total": match_count},
        "match_count": match_count,
    }


def build_content_search_display_data(
    *,
    pattern: str,
    path: str,
    matches: Iterable[Any],
    offset: int,
    total_rows: int,
    match_count: int,
) -> dict[str, Any]:
    """构造 content-search-results 展示数据，不解析模型正文。

    ``page.total`` 按输出行（含上下文行）计，与 ``offset`` 同一口径；``match_count`` 是命中数，给调用行用。
    """

    rows = [
        {
            "path": item.file_path,
            "line": item.line_number,
            "content": _bounded_search_line(item.content),
            "is_match": item.is_match,
        }
        for item in matches
    ]
    return {
        "kind": "content-search-results",
        "pattern": pattern,
        "path": path,
        "matches": rows,
        "page": {"offset": offset, "total": total_rows},
        "match_count": match_count,
    }


def _bounded_search_line(value: str) -> str:
    """限制 UI 命中行长度，避免 display_data 携带超长源码行。"""

    if len(value) <= _SEARCH_LINE_DISPLAY_LIMIT:
        return value
    return value[:_SEARCH_LINE_DISPLAY_LIMIT] + "…"
