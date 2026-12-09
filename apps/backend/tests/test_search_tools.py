from itertools import count
from pathlib import Path
from time import monotonic
from types import SimpleNamespace

import pytest

from app.core.tool.schemas import ToolExecutionContext
from app.core.workflow.cancel.run_cancellation_registry import cancellation_registry
from app.tools.tool_handler.file.find_files import FindFilesTool
from app.tools.tool_handler.file.search.content_engine import search_content
from app.tools.tool_handler.file.search.errors import SearchCancelled, SearchTimedOut
from app.tools.tool_handler.file.search.gitignore_rules import GitignoreMatcher
from app.tools.tool_handler.file.search.ignore_matcher import IgnoredPaths
from app.tools.tool_handler.file.search.result import ContentSearchPage
from app.tools.tool_handler.file.search.scope import SearchScope
from app.tools.tool_handler.file.search_content import SearchContentTool


def _context(root: Path, *, session_id: int = 1) -> ToolExecutionContext:
    return ToolExecutionContext(
        step_id="step-1",
        session_id=session_id,
        workspace_id=1,
        workspace_root=root,
        run_id=1, turn=1,
    )


def test_search_scope_accepts_file_and_directory(tmp_path: Path) -> None:
    source = tmp_path / "src" / "main.py"
    source.parent.mkdir()
    source.write_text("needle\nother\n", encoding="utf-8")

    file_scope = SearchScope.from_path(tmp_path, source, session_id=1, deadline=monotonic() + 5)
    directory_scope = SearchScope.from_path(
        tmp_path, source.parent, session_id=1, deadline=monotonic() + 5
    )

    assert file_scope.kind == "file"
    assert list(file_scope.iter_files(IgnoredPaths())) == [source]
    assert directory_scope.kind == "directory"
    assert list(directory_scope.iter_files(IgnoredPaths())) == [source]


def test_search_content_supports_a_single_file(tmp_path: Path) -> None:
    source = tmp_path / "main.py"
    source.write_text("before\nneedle here\nafter\n", encoding="utf-8")

    observation = SearchContentTool().execute(
        pattern="needle",
        path="main.py",
        execution_context=_context(tmp_path),
    )

    assert observation.status == "success"
    assert "main.py:2→needle here" in (observation.content or "")
    assert observation.display_data["kind"] == "content-search-results"
    assert observation.display_data["matches"] == [
        {"path": "main.py", "line": 2, "content": "needle here", "is_match": True}
    ]


def test_search_content_recurses_directory_and_skips_binary(tmp_path: Path) -> None:
    source = tmp_path / "src" / "main.py"
    source.parent.mkdir()
    source.write_text("needle\n", encoding="utf-8")
    (source.parent / "image.bin").write_bytes(b"needle\x00binary")

    observation = SearchContentTool().execute(
        pattern="needle",
        path="src",
        execution_context=_context(tmp_path),
    )

    assert observation.status == "success"
    assert "src/main.py:1→needle" in (observation.content or "")
    assert observation.display_data["page"] == {"offset": 0, "total": 1}


def test_search_content_returns_structured_engine_page_and_paginates(tmp_path: Path) -> None:
    source = tmp_path / "main.py"
    source.write_text("needle one\nneedle two\n", encoding="utf-8")
    scope = SearchScope.from_path(tmp_path, source.parent, session_id=1, deadline=monotonic() + 5)

    page = search_content(scope, "needle", limit=1, offset=1)

    assert isinstance(page, ContentSearchPage)
    assert page.total_rows == 2
    assert page.match_count == 2
    assert len(page.matches) == 1
    assert page.matches[0].line_number == 2


def test_search_content_rejects_invalid_path(tmp_path: Path) -> None:
    observation = SearchContentTool().execute(
        pattern="needle",
        path="missing.py",
        execution_context=_context(tmp_path),
    )

    assert observation.status == "error"
    assert "no such file or directory" in observation.content


def test_search_content_has_cooperative_thread_timeout(tmp_path: Path, monkeypatch) -> None:
    source = tmp_path / "main.py"
    source.write_text("needle\n" * 20, encoding="utf-8")
    # 只替换搜索边界的时钟；不修改全局 time，也不依赖固定的检查次数。
    ticks = count()
    clock = SimpleNamespace(monotonic=lambda: float(next(ticks)))
    monkeypatch.setattr("app.tools.tool_handler.file.search.scope.time", clock)
    monkeypatch.setattr("app.tools.tool_handler.file.search_content.time", clock)

    observation = SearchContentTool().execute(
        pattern="needle",
        path="main.py",
        execution_context=_context(tmp_path),
    )

    assert observation.status == "error"
    assert observation.status == "error"


@pytest.fixture
def search_session():
    session_id = 9876
    try:
        yield session_id
    finally:
        cancellation_registry.consume(session_id)


@pytest.mark.parametrize("tool_type", [FindFilesTool, SearchContentTool])
@pytest.mark.parametrize("interrupt", ["timeout", "cancel"])
def test_search_interrupts_even_without_candidates(
    tmp_path: Path, monkeypatch, search_session, tool_type, interrupt
) -> None:
    empty = tmp_path / "empty"
    empty.mkdir()
    if interrupt == "timeout":
        monkeypatch.setattr(tool_type, "timeout_seconds", 0.0)
    else:
        cancellation_registry.request_cancel(search_session)

    observation = tool_type().execute(
        pattern="needle", path="empty", execution_context=_context(tmp_path, session_id=search_session)
    )

    if interrupt == "timeout":
        assert observation.status == "error"
        assert observation.status == "error"
    else:
        assert observation.status == "cancelled"
        assert observation.content.startswith("cancelled: ")


@pytest.mark.parametrize("filter_kind", ["ignore", "glob"])
@pytest.mark.parametrize("interrupt", ["timeout", "cancel"])
def test_search_interrupts_while_traversing_filtered_entries(
    tmp_path: Path, monkeypatch, search_session, filter_kind, interrupt
) -> None:
    """中断必须发生在遍历途中，不能等到产出候选文件或扫完整棵树。"""
    nested = tmp_path / "tree" / "nested"
    nested.mkdir(parents=True)
    for index in range(3):
        (nested / f"{index}.txt").write_text("needle\n", encoding="utf-8")
    if filter_kind == "ignore":
        (tmp_path / ".gitignore").write_text("*.txt\n", encoding="utf-8")
    now = 0.0
    visited = []
    match_file = GitignoreMatcher.match_file

    def interrupt_after_first_entry(self, path):
        nonlocal now
        if path.suffix == ".txt" and path not in visited:
            visited.append(path)
            if interrupt == "timeout":
                now = 6.0
            else:
                cancellation_registry.request_cancel(search_session)
        return match_file(self, path)

    monkeypatch.setattr(GitignoreMatcher, "match_file", interrupt_after_first_entry)
    monkeypatch.setattr(
        "app.tools.tool_handler.file.search.scope.time", SimpleNamespace(monotonic=lambda: now)
    )
    scope = SearchScope.from_path(tmp_path, tmp_path / "tree", session_id=search_session, deadline=5.0)

    with pytest.raises(SearchTimedOut if interrupt == "timeout" else SearchCancelled):
        list(scope.iter_files(IgnoredPaths(), "*.py" if filter_kind == "glob" else None))
    assert len(visited) == 1


def test_find_files_supports_a_single_file(tmp_path: Path) -> None:
    source = tmp_path / "main.py"
    source.write_text("x\n", encoding="utf-8")

    observation = FindFilesTool().execute(
        pattern="*.py",
        path="main.py",
        execution_context=_context(tmp_path),
    )

    assert observation.status == "success"
    assert observation.content == "main.py"
    assert observation.display_data["kind"] == "file-list"


def test_search_tool_schemas_are_split_and_thread_based() -> None:
    content_definition = SearchContentTool().to_definition()
    files_definition = FindFilesTool().to_definition()

    assert content_definition.name == "search_content"
    assert files_definition.name == "find_files"
    assert "target" not in content_definition.args_model.model_json_schema()["properties"]
    assert "target" not in files_definition.args_model.model_json_schema()["properties"]


def test_find_files_has_cooperative_thread_timeout(tmp_path: Path, monkeypatch) -> None:
    (tmp_path / "main.py").write_text("x\n", encoding="utf-8")
    monkeypatch.setattr(FindFilesTool, "timeout_seconds", 0.0)

    observation = FindFilesTool().execute(
        pattern="*.py",
        path=".",
        execution_context=_context(tmp_path),
    )

    assert observation.status == "error"
    assert observation.status == "error"


# 目的：列表结果数量有上限（卡片与模型共用），超出由 schema 拒绝而不是整份下发；潜在缺陷：limit=5000 时全量渲染。
def test_list_tools_reject_limits_above_the_shared_maximum() -> None:
    import pytest
    from pydantic import ValidationError

    from app.common.config.constant import Constant
    from app.tools.tool_models.find_files_args import FindFilesArgs
    from app.tools.tool_models.search_content_args import SearchContentArgs

    top = Constant.Tools.LIST_RESULT_LIMIT_MAX
    assert SearchContentArgs(pattern="x", path=".", limit=top).limit == top
    with pytest.raises(ValidationError):
        SearchContentArgs(pattern="x", path=".", limit=top + 1)
    with pytest.raises(ValidationError):
        FindFilesArgs(pattern="*", path=".", limit=top + 1)


def test_search_stops_inside_a_large_file_not_only_between_files(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """搜索不限文件体积：逐行检查取消与超时，大文件读到一半也能停下（曾因整读只在文件之间检查）。"""
    source = tmp_path / "big.log"
    source.write_text("line\n" * 1_000, encoding="utf-8")
    scope = SearchScope.from_path(tmp_path, source, session_id=1, deadline=monotonic() + 5)
    checks = count()

    def stop_midway(self: SearchScope) -> None:
        if next(checks) == 10:
            raise SearchTimedOut("search timed out")

    monkeypatch.setattr(SearchScope, "check_cancel_and_timeout", stop_midway)

    with pytest.raises(SearchTimedOut):
        search_content(scope, "line")
