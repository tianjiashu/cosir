"""检索类工具空手而归或只命中一部分时，就地说清匹配口径与没搜的东西；有命中且没排除时不加字。

模型分不清「确实没有」和「写法不对 / 被挡掉了」时只能换说法盲试，这里守住四个出口：文件内容搜索、文件名
搜索（忽略规则与读不成文本的文件）、延迟工具点名（目录里没有的名字）、MCP 注册表（只按服务名匹配）。
"""

from __future__ import annotations

from pathlib import Path

import pytest

from app.core.tool.handler.deferred.catalog_search import search_catalog, unknown_selected
from app.core.tool.handler.deferred.deferred_catalog import DeferredEntry
from app.core.tool.handler.search_mcp_registry import SearchMCPRegistryTool
from app.core.tool.schemas import ToolExecutionContext
from app.tools.tool_handler.file.find_files import FindFilesTool
from app.tools.tool_handler.file.search_content import SearchContentTool


def _context(root: Path) -> ToolExecutionContext:
    return ToolExecutionContext(
        step_id="step-1", session_id=1, workspace_id=1, workspace_root=root, run_id=1, turn=1
    )


@pytest.fixture
def workspace(tmp_path: Path) -> Path:
    (tmp_path / "node_modules" / "pkg").mkdir(parents=True)
    (tmp_path / "node_modules" / "pkg" / "lib.js").write_text("needle\n", encoding="utf-8")
    (tmp_path / "src").mkdir()
    (tmp_path / "src" / "app.py").write_text("print('hi')\n", encoding="utf-8")
    (tmp_path / "src" / "blob.bin").write_bytes(b"\0needle")
    (tmp_path / ".gitignore").write_text("node_modules/\n", encoding="utf-8")
    return tmp_path


def test_empty_content_search_names_what_was_not_searched(workspace: Path) -> None:
    found = SearchContentTool().execute(
        pattern="needle", path=".", execution_context=_context(workspace)
    )
    assert found.content.startswith("No matches found.")
    assert "1 paths were skipped by .gitignore or .cosir/.fileignore" in found.content
    assert "1 files were not searched (binary or a line too long)" in found.content


def test_naming_an_ignored_directory_explicitly_still_explains_why_nothing_came_back(
    workspace: Path,
) -> None:
    found = FindFilesTool().execute(
        pattern="*.js", path="node_modules", execution_context=_context(workspace)
    )
    assert found.content.startswith("No files found.")
    assert "even when named explicitly; use read_file or the terminal" in found.content


def test_results_or_plain_misses_add_no_words(workspace: Path) -> None:
    hit = FindFilesTool().execute(pattern="*.py", path="src", execution_context=_context(workspace))
    assert "skipped" not in hit.content
    miss = FindFilesTool().execute(
        pattern="*.rs", path="src", execution_context=_context(workspace)
    )
    assert miss.content == "No files found."


def _entry(name: str) -> DeferredEntry:
    return DeferredEntry({"name": name, "description": f"{name} tool", "parameters": {}})


def test_select_reports_names_that_are_not_in_the_catalog() -> None:
    catalog = [_entry("browser_navigate"), _entry("propose_configuration")]
    query = "select:propose_configuration,read_config,browser_navigate,read_config"
    assert [entry.name for entry in search_catalog(catalog, query, 5)] == [
        "propose_configuration",
        "browser_navigate",
    ]
    assert unknown_selected(catalog, query) == ["read_config"]
    assert unknown_selected(catalog, "browser") == []


class _NoServers:
    def search(self, *_args: object) -> list[object]:
        return []


def test_an_empty_registry_search_says_it_only_matches_server_names() -> None:
    result = SearchMCPRegistryTool(_NoServers()).execute(  # type: ignore[arg-type]
        "headless chrome automation", 8, _context(Path("/w"))
    )
    assert "matches server names only" in result.content
