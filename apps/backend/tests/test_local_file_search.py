"""本机文件名搜索（``POST /local-files/search``）：只在本机标签的树根以下，不跟出根的目录链接、不进伪文件树，可取消。"""

import json
import threading
from pathlib import Path

import pytest
from fastapi.testclient import TestClient

from app.app import app
from app.host_platform.host_platform import HostPlatform
from app.service.depends import get_file_browser_service
from app.service.file_browser import FileBrowserService
from app.service.file_browser.location.local_location import LocalLocation
from tests.file_browser_support import name_search
from tests.http_test_support import TRUSTED_HEADERS


@pytest.fixture
def tree(tmp_path: Path) -> Path:
    """``tree/`` 是树根；``outside/`` 在根外，``tree/escape`` 链到它，``tree/sub/up`` 链回树根。"""
    root = tmp_path / "tree"
    (root / "sub" / "deep").mkdir(parents=True)
    (root / "a.md").write_text("a")
    (root / "sub" / "b.md").write_text("b")
    (root / "sub" / "deep" / "c.md").write_text("c")
    (tmp_path / "outside").mkdir()
    (tmp_path / "outside" / "far.md").write_text("far")
    (tmp_path / "sibling.md").write_text("s")
    (root / "escape").symlink_to(tmp_path / "outside", target_is_directory=True)
    (root / "sub" / "up").symlink_to(root, target_is_directory=True)
    return root


@pytest.fixture
def client():
    service = get_file_browser_service()
    app.dependency_overrides[get_file_browser_service] = lambda: service
    try:
        yield TestClient(app, headers=TRUSTED_HEADERS)
    finally:
        app.dependency_overrides.clear()


def _batches(response) -> list[dict]:
    assert response.status_code == 200, response.text
    return [json.loads(line) for line in response.text.splitlines()]


def test_search_stays_under_the_root_and_reports_absolute_paths(client, tree: Path) -> None:
    batches = _batches(
        client.post("/local-files/search", json={"query": "*.md", "root": str(tree)})
    )
    paths = {entry["path"] for batch in batches for entry in batch["entries"]}
    assert paths == {
        (tree / "a.md").as_posix(),
        (tree / "sub" / "b.md").as_posix(),
        (tree / "sub" / "deep" / "c.md").as_posix(),
    }
    last = batches[-1]
    assert last["complete"] is True and last["next_offset"] is None
    assert last["skipped_reasons"] == {
        "链接到搜索范围外的目录不搜索": 1,
        "目录链接形成循环": 1,
    }


def test_query_with_slash_matches_paths_relative_to_the_root(client, tree: Path) -> None:
    batches = _batches(
        client.post("/local-files/search", json={"query": "sub/deep/*", "root": str(tree)})
    )
    assert [e["path"] for b in batches for e in b["entries"]] == [
        (tree / "sub" / "deep" / "c.md").as_posix()
    ]


def test_search_does_not_enter_pseudo_file_trees(tree: Path, monkeypatch) -> None:
    """以 ``/`` 为根时 ``/proc``、``/sys``、``/dev`` 就在树里；伪文件树是平台事实，这里把 ``sub/deep``
    当成伪文件树。"""
    # 伪文件树的根按小写写（判定把候选路径折成小写比较）。
    pseudo = str((tree / "sub" / "deep").resolve()).lower()
    monkeypatch.setattr(HostPlatform.current(), "pseudo_file_tree_roots", (pseudo,))
    batches = name_search(LocalLocation(str(tree), str(tree)), "*.md")
    assert {e.path for b in batches for e in b.entries} == {
        (tree / "a.md").as_posix(),
        (tree / "sub" / "b.md").as_posix(),
    }
    assert batches[-1].skipped_reasons["系统伪文件目录不搜索"] == 1


def test_search_cancellation_stops_the_walk(tree: Path) -> None:
    """取消不等整树结束：置位后迭代器在下一个条目处结束，不再交出最后一批（``complete``）。"""
    for index in range(250):
        (tree / f"file{index}.txt").write_text("x")
    cancelled = threading.Event()
    location = LocalLocation(str(tree), str(tree))
    batches = FileBrowserService().search_pages(location, "*.txt", False, 0, 10_000, cancelled)
    result: list = []

    def walk() -> None:
        result.append(next(batches))
        cancelled.set()
        result.extend(batches)

    worker = threading.Thread(target=walk, daemon=True)
    worker.start()
    worker.join(timeout=10)
    assert not worker.is_alive()
    assert result[0]["entries"] and not result[0]["complete"]
    assert all(not batch["complete"] for batch in result)


def test_search_root_errors_map_before_the_stream(client, tree: Path) -> None:
    missing = client.post("/local-files/search", json={"query": "x", "root": str(tree / "gone")})
    assert (missing.status_code, missing.json()["detail"]["code"]) == (404, "FILE_NOT_FOUND")
    relative = client.post("/local-files/search", json={"query": "x", "root": "relative"})
    assert relative.status_code == 400
    assert client.post("/local-files/search", json={"query": "x"}).status_code == 422
