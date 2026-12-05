"""文件浏览器隐藏设置：系统级、按本机绝对路径，工作区与本机两种来源互相生效；不改变 Agent 的搜索与读取。"""

import json
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path

import pytest
from fastapi.testclient import TestClient

from app.app import app
from app.common.path.system_cosir import system_file_browser_visibility_file
from app.core.tool.schemas import ToolExecutionContext
from app.service.depends import get_file_browser_service, get_workspace_crud
from app.service.file_browser import FileBrowserService
from app.service.file_browser.file_browser_visibility import FileBrowserVisibility
from app.service.file_browser.file_models import FileConflictError
from app.service.file_browser.location.local_location import LocalLocation
from app.service.file_browser.location.workspace_location import WorkspaceLocation
from app.tools.tool_handler.file.find_files import FindFilesTool
from app.tools.tool_handler.file.search_content import SearchContentTool
from tests.file_browser_support import name_search
from tests.http_test_support import TRUSTED_HEADERS
from tests.platform_marks import cross_platform, skip_on

pytestmark = cross_platform


@pytest.fixture
def root(tmp_path: Path) -> Path:
    path = (tmp_path / "workspace").resolve()
    path.mkdir()
    return path


@pytest.fixture
def files(root: Path, isolated_storage):
    get_workspace_crud().create("demo", str(root))
    service = FileBrowserService()
    yield service
    service.close()


def hide(*paths: Path) -> None:
    FileBrowserVisibility.change([str(path) for path in paths], ignored=True)


def search_paths(location, query="*", include_directories=False) -> set[str]:
    return {
        entry.path
        for batch in name_search(location, query, include_directories=include_directories)
        for entry in batch.entries
    }


def test_missing_settings_are_read_only(files):
    assert files.visibility().ignored_paths == ()
    assert not system_file_browser_visibility_file().exists()


def test_exact_subtree_filter_and_preview_survive(files, root, monkeypatch):
    for name in ["src/a", "src/abc"]:
        (root / name).mkdir(parents=True)
        (root / name / "test.py").write_text("needle")
    hide(root / "src/a")
    page = files.directory(WorkspaceLocation(1, "src"), None, 10)
    assert [entry.path for entry in page.entries] == ["src/abc"]
    assert page.total == page.hidden_count == 1
    assert files.directory(WorkspaceLocation(1, "src/a"), None, 10).entries == []
    assert files.info(WorkspaceLocation(1, "src/a/test.py")).kind == "text"
    from app.service.file_browser.search import name_search as module

    scan = module.directory_entries

    def guarded_scan(path):
        assert path != root / "src/a", "被隐藏的目录不应继续扫描"
        return scan(path)

    monkeypatch.setattr(module, "directory_entries", guarded_scan)
    assert search_paths(WorkspaceLocation(1), "*.py") == {"src/abc/test.py"}
    candidates = search_paths(WorkspaceLocation(1), include_directories=True)
    assert "src/a" not in candidates
    assert "src/abc" in candidates


def test_hidden_paths_apply_across_sources(files, root):
    """同一个位置在工作区里看与从本机标签看是同一个：从哪边隐藏，两边一起生效。"""
    (root / "docs").mkdir()
    (root / "docs" / "keep.md").write_text("k")
    (root / "docs" / "secret.md").write_text("s")
    (root / "build").mkdir()
    # 从本机标签隐藏（绝对路径），工作区列表与搜索随之隐藏。
    hide(root / "docs" / "secret.md")
    workspace = files.directory(WorkspaceLocation(1, "docs"), None, 10)
    assert [entry.path for entry in workspace.entries] == ["docs/keep.md"]
    assert search_paths(WorkspaceLocation(1), "*.md") == {"docs/keep.md"}
    # 从工作区隐藏（前端交上来的同样是绝对路径），本机列表与搜索随之隐藏。
    hide(root / "build")
    local = files.directory(LocalLocation(str(root), str(root)), None, 10)
    assert [entry.path for entry in local.entries] == [(root / "docs").as_posix()]
    assert local.hidden_count == 1
    assert search_paths(LocalLocation(str(root), str(root)), "*", include_directories=True) == {
        (root / "docs").as_posix(),
        (root / "docs" / "keep.md").as_posix(),
    }


def test_hidden_paths_follow_the_absolute_location_not_the_workspace(files, root, tmp_path):
    """隐藏按绝对路径记：工作区整体搬了目录，原来的隐藏项不跟过去（绿地取舍，不追踪搬家）。"""
    (root / "notes").mkdir()
    hide(root / "notes")
    assert files.directory(WorkspaceLocation(1), None, 10).entries == []
    moved = tmp_path / "moved"
    root.rename(moved)
    get_workspace_crud().create("moved", str(moved))
    assert [entry.path for entry in files.directory(WorkspaceLocation(2), None, 10).entries] == [
        "notes"
    ]


def test_restart_restore_and_undo_only_actual_changes(files, root):
    hide(root / "old")
    result = files.change_visibility(
        [str(root / "old"), str(root / "new"), f"{root}/./new/"], ignored=True
    )
    assert result.changed_paths == ((root / "new").as_posix(),)
    assert files.visibility().ignored_paths == (
        (root / "new").as_posix(),
        (root / "old").as_posix(),
    )
    undone = files.change_visibility(list(result.changed_paths), ignored=False)
    assert undone.settings.ignored_paths == ((root / "old").as_posix(),)
    # 路径不存在也能恢复；重复恢复不产生新变更，revision 不变。
    again = files.change_visibility([str(root / "new")], ignored=False)
    assert again.changed_paths == ()
    assert again.settings.revision == undone.settings.revision


def test_paging_invalidated_by_api_and_external_settings(files, root):
    (root / "src").mkdir()
    for name in ["a", "b", "c"]:
        (root / "src" / name).touch()
    location = WorkspaceLocation(1, "src")
    first = files.directory(location, None, 1)
    hide(root / "src" / "b")
    with pytest.raises(FileConflictError):
        files.directory(location, first.next_cursor, 1)
    first = files.directory(location, None, 1)
    system_file_browser_visibility_file().write_text(
        json.dumps({"ignored_paths": [str(root / "src" / "c")]})
    )
    with pytest.raises(FileConflictError):
        files.directory(location, first.next_cursor, 1)
    assert [e.path for e in files.directory(location, None, 10).entries] == ["src/a", "src/b"]


def test_special_names_are_literals_and_aliases_are_independent(files, root):
    for name in ["[a].txt", "a.txt", "#x", "!x", "space "]:
        (root / name).touch()
    (root / "alias").symlink_to(root / "a.txt")
    hide(*(root / name for name in ["[a].txt", "#x", "!x", "space ", "alias"]))
    assert search_paths(WorkspaceLocation(1), "*.txt") == {"a.txt"}
    assert "alias" not in search_paths(WorkspaceLocation(1))


@skip_on("linux", reason="只有默认不分大小写的平台折叠比较")
def test_hidden_paths_compare_case_insensitively_where_the_disk_does(files, root):
    (root / "Docs").mkdir()
    hide(root / "docs")
    assert files.directory(WorkspaceLocation(1), None, 10).hidden_count == 1


@pytest.mark.parametrize("path", ["", "relative", "./x", "/", "//", "a\x00b", "/a\x00b"])
def test_reject_invalid_paths_at_settings_boundary(files, path):
    with pytest.raises(ValueError):
        files.change_visibility([path], ignored=True)


@pytest.mark.parametrize(
    ("raw", "platform", "canonical"),
    [
        ("/a//b/./c/../d/", "linux", "/a/b/d"),
        ("//a/b", "darwin", "/a/b"),
        ("C:\\Users\\me\\..\\you\\", "win32", "C:/Users/you"),
        ("c:/Repo/src", "win32", "C:/Repo/src"),
        ("\\\\server\\share\\dir\\f.md", "win32", "//server/share/dir/f.md"),
    ],
)
def test_canonical_form_matches_the_frontend_local_path(use_platform, raw, platform, canonical):
    use_platform(platform)
    assert FileBrowserVisibility.canonical(raw) == canonical


@pytest.mark.parametrize("raw", ["C:\\", "C:", "relative\\x", "\\x", "\\\\server\\share"])
def test_windows_rejects_roots_and_relative_forms(use_platform, raw):
    use_platform("win32")
    with pytest.raises(ValueError):
        FileBrowserVisibility.canonical(raw)


def test_concurrent_changes_preserve_both_updates(isolated_storage, tmp_path):
    def update(path):
        FileBrowserVisibility.change([path], ignored=True)

    with ThreadPoolExecutor(max_workers=2) as pool:
        list(pool.map(update, [str(tmp_path / "a"), str(tmp_path / "b")]))
    assert FileBrowserVisibility.read().ignored_paths == (
        (tmp_path / "a").as_posix(),
        (tmp_path / "b").as_posix(),
    )


def test_invalid_settings_file_is_reported_not_ignored(files):
    system_file_browser_visibility_file().parent.mkdir(parents=True, exist_ok=True)
    system_file_browser_visibility_file().write_text(json.dumps({"ignored_paths": ["relative"]}))
    with pytest.raises(ValueError, match="隐藏配置无效"):
        files.directory(WorkspaceLocation(1), None, 10)


def test_browser_settings_never_change_agent_tools(files, root):
    (root / "src").mkdir()
    (root / "src/secret.py").write_text("unique_needle\n")
    hide(root / "src")
    assert search_paths(WorkspaceLocation(1), "*.py") == set()
    context = ToolExecutionContext(
        step_id="step-1", session_id=1, workspace_id=1, workspace_root=root, run_id=1, turn=1
    )
    found = FindFilesTool().execute(pattern="*.py", path=".", execution_context=context)
    content = SearchContentTool().execute(
        pattern="unique_needle", path="src", execution_context=context
    )
    assert found.status == content.status == "success"
    assert "src/secret.py" in found.content
    assert "unique_needle" in content.content


def test_http_mutation_and_search_contract(files, root):
    (root / "hide.txt").write_text("still readable")
    app.dependency_overrides[get_file_browser_service] = lambda: files
    try:
        client = TestClient(app, headers=TRUSTED_HEADERS)
        url = "/file-browser/visibility"
        bad = client.patch(url, json={"paths": ["hide.txt"], "ignored": True})
        assert bad.status_code == 400
        response = client.patch(url, json={"paths": [str(root / "hide.txt")], "ignored": True})
        assert response.status_code == 200
        body = response.json()
        assert body["changed_paths"] == [(root / "hide.txt").as_posix()]
        assert body["settings"]["ignored_paths"] == [(root / "hide.txt").as_posix()]
        current = client.get(url).json()
        assert current == body["settings"]
        batches = client.post(
            "/workspaces/1/files/search", json={"query": "*.txt", "include_directories": True}
        )
        assert all(not batch["entries"] for batch in map(json.loads, batches.text.splitlines()))
        local = client.post("/local-files/search", json={"query": "*.txt", "root": str(root)})
        assert all(not batch["entries"] for batch in map(json.loads, local.text.splitlines()))
        assert (
            client.get("/workspaces/1/files/info", params={"path": "hide.txt"}).status_code == 200
        )
        # 工作区级的旧接口已删除。
        assert client.get("/workspaces/1/files/visibility").status_code in (404, 405)
    finally:
        app.dependency_overrides.pop(get_file_browser_service)
