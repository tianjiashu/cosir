"""界面读取文件（文件面板）：用户看自己的文件不受限——工作区里的链接指向哪里读哪里，系统 ``.cosir`` 也能看；
只拒设备与伪文件。受保护路径是 Agent 的规则：Agent 读系统 ``.cosir`` 仍被拒。

系统 ``.cosir`` 由 autouse 夹具指到 ``tmp_path / "data" / ".cosir"``；把工作区设成 ``tmp_path / "data"``
就是「工作区是主目录」的情形：系统 ``.cosir`` 落在工作区里。
"""

import json
from collections.abc import Iterator
from contextlib import contextmanager
from pathlib import Path

import pytest
from fastapi.testclient import TestClient
from PIL import Image

from app.app import app
from app.service.depends import get_file_browser_service, get_workspace_crud
from app.service.file_browser.file_watch import WatchedPaths
from app.service.file_browser.location.local_location import LocalLocation
from app.tools.file_system.path_resolver import PathResolver
from app.common.path import system_cosir as paths
from tests.http_test_support import TRUSTED_HEADERS
from tests.platform_marks import cross_platform, requires_posix_permissions, skip_on

pytestmark = cross_platform

MARKER = "sk-ui-protected-marker"


@pytest.fixture
def home(tmp_path: Path) -> Path:
    """主目录：系统 ``.cosir`` 里有密钥，``skills/`` 是只读例外；``notes.md`` 是普通文件。"""
    root = tmp_path / "data"
    cosir = paths.system_cosir_dir()
    assert cosir == root / ".cosir"
    (cosir / "skills" / "demo").mkdir(parents=True)
    (cosir / ".env").write_text(f"OPENAI_API_KEY={MARKER}\n", encoding="utf-8")
    (cosir / "skills" / "demo" / "SKILL.md").write_text("# demo\n", encoding="utf-8")
    (root / "notes.md").write_text("hello", encoding="utf-8")
    return root


@pytest.fixture
def outside(tmp_path: Path) -> Path:
    """工作区（主目录）之外的普通文件。"""
    path = tmp_path / "elsewhere" / "report.md"
    path.parent.mkdir()
    path.write_text("outside needle", encoding="utf-8")
    return path


@pytest.fixture
def client(home: Path, isolated_storage):
    get_workspace_crud().create("home", str(home))
    files = get_file_browser_service()
    app.dependency_overrides[get_file_browser_service] = lambda: files
    try:
        yield TestClient(app, headers=TRUSTED_HEADERS)
    finally:
        app.dependency_overrides.clear()
        files.close()


def _code(response) -> str:
    return response.json()["detail"]["code"]


# ── 工作区文件接口 ───────────────────────────────────────────────────────────


def test_workspace_reads_system_cosir_for_the_user(client: TestClient, home: Path) -> None:
    """工作区是主目录时系统 ``.cosir`` 在工作区里：用户能看、能列。"""
    info = client.get("/workspaces/1/files/info", params={"path": ".cosir/.env"})
    assert info.status_code == 200
    text = client.get(
        "/workspaces/1/files/text",
        params={"path": ".cosir/.env", "version": info.json()["version"]},
    )
    assert MARKER in text.json()["text"]
    listing = client.get("/workspaces/1/files/directory", params={"path": ".cosir"})
    assert {entry["name"] for entry in listing.json()["entries"]} >= {".env", "skills"}


def test_workspace_links_are_followed_wherever_they_point(
    client: TestClient, home: Path, outside: Path
) -> None:
    (home / "report-link").symlink_to(outside)
    (home / "elsewhere").symlink_to(outside.parent, target_is_directory=True)
    (home / "dangling-link").symlink_to(outside.parent / "gone.md")
    info = client.get("/workspaces/1/files/info", params={"path": "report-link"})
    assert info.status_code == 200
    # 界面看到的是工作区里的链接路径，读到的是链接目标。
    assert info.json()["path"] == "report-link"
    text = client.get(
        "/workspaces/1/files/text",
        params={"path": "report-link", "version": info.json()["version"]},
    )
    assert text.json()["text"] == "outside needle"
    entries = {
        entry["name"]: entry
        for entry in client.get("/workspaces/1/files/directory", params={"path": ""}).json()[
            "entries"
        ]
    }
    assert entries["elsewhere"]["kind"] == "directory"
    inside = client.get("/workspaces/1/files/directory", params={"path": "elsewhere"}).json()[
        "entries"
    ]
    assert [entry["name"] for entry in inside] == ["report.md"]
    dangling = client.get("/workspaces/1/files/info", params={"path": "dangling-link"})
    assert (dangling.status_code, _code(dangling)) == (404, "FILE_NOT_FOUND")


def test_workspace_rejects_links_to_devices(client: TestClient, home: Path) -> None:
    (home / "null-link").symlink_to("/dev/null")
    assert client.get("/workspaces/1/files/info", params={"path": "null-link"}).status_code == 400


def test_agent_still_cannot_read_system_cosir(home: Path) -> None:
    """受保护路径只挡 Agent：界面能看的 ``.env``，Agent 的读取入口照样拒绝。"""
    resolved, error = PathResolver(home).resolve_for_read(".cosir/.env")
    assert resolved is None
    assert error


# ── 本机文件接口 ─────────────────────────────────────────────────────────────


@pytest.fixture
def local(home: Path) -> TestClient:
    service = get_file_browser_service()
    app.dependency_overrides[get_file_browser_service] = lambda: service
    try:
        yield TestClient(app, headers=TRUSTED_HEADERS)
    finally:
        app.dependency_overrides.clear()


def test_local_info_and_text_read_files_outside_any_workspace(
    local: TestClient, outside: Path
) -> None:
    link = outside.parent / "alias.md"
    link.symlink_to(outside)
    written = f"{outside.parent}/./sub/../alias.md"
    info = local.get("/local-files/info", params={"path": written})
    assert info.status_code == 200
    body = info.json()
    # 界面看到的是请求的路径（规范化、不解析链接，``/`` 分隔），读到的是链接目标。
    assert body["path"] == link.as_posix()
    assert body["name"] == "alias.md"
    assert body["kind"] == "markdown"
    assert "root_path" not in body
    text = local.get("/local-files/text", params={"path": str(outside), "version": body["version"]})
    assert text.status_code == 200
    assert text.json()["text"] == "outside needle"


def test_local_entry_tells_directory_file_unavailable_and_missing(
    local: TestClient, outside: Path
) -> None:
    folder = outside.parent
    (folder / "broken").symlink_to(folder / "gone")
    entry = local.get("/local-files/entry", params={"path": f"{folder}/"}).json()
    assert entry == {
        "path": folder.as_posix(),
        "name": folder.name,
        "kind": "directory",
        "symlink": False,
        "hint": None,
    }
    assert local.get("/local-files/entry", params={"path": str(outside)}).json()["kind"] == "file"
    broken = local.get("/local-files/entry", params={"path": str(folder / "broken")}).json()
    assert broken["kind"] == "unavailable" and broken["symlink"] is True
    missing = local.get("/local-files/entry", params={"path": str(folder / "nope")})
    assert (missing.status_code, _code(missing)) == (404, "FILE_NOT_FOUND")


def test_local_directory_lists_absolute_paths_in_pages(local: TestClient, outside: Path) -> None:
    folder = outside.parent
    (folder / "sub").mkdir()
    (folder / "loop").symlink_to(folder)
    root = str(folder)
    first = local.get(
        "/local-files/directory", params={"path": str(folder), "root": root, "limit": 2}
    ).json()
    assert first["path"] == folder.as_posix()
    assert first["total"] == 3
    # 文件夹在前；指回自己的链接是环，不能再点进去。
    assert [(e["name"], e["kind"]) for e in first["entries"]] == [
        ("sub", "directory"),
        ("loop", "unavailable"),
    ]
    assert first["entries"][0]["path"] == (folder / "sub").as_posix()
    rest = local.get(
        "/local-files/directory",
        params={"path": str(folder), "root": root, "cursor": first["next_cursor"]},
    ).json()
    assert [e["path"] for e in rest["entries"]] == [outside.as_posix()]
    assert rest["next_cursor"] is None
    listing = "/local-files/directory"
    assert local.get(listing, params={"path": str(outside), "root": root}).status_code >= 400
    assert local.get(listing, params={"path": "relative", "root": root}).status_code == 400


@pytest.fixture
def dotfiles(tmp_path: Path) -> Path:
    """``home/dotfiles/home-link -> home``：指向上级目录的链接。"""
    home = tmp_path / "home"
    (home / "dotfiles").mkdir(parents=True)
    (home / "notes.md").write_text("x", encoding="utf-8")
    (home / "dotfiles" / "home-link").symlink_to(home, target_is_directory=True)
    return home / "dotfiles"


def _listed(local: TestClient, path: Path, root: Path, **params: object) -> dict:
    response = local.get(
        "/local-files/directory", params={"path": str(path), "root": str(root), **params}
    )
    assert response.status_code == 200, response.text
    return response.json()


def test_local_entry_of_link_to_an_ancestor_is_a_directory(
    local: TestClient, dotfiles: Path
) -> None:
    """成环取决于在哪棵树里看，``entry`` 只回答是什么：指向上级目录的链接从文档点开也是文件夹。"""
    entry = local.get("/local-files/entry", params={"path": str(dotfiles / "home-link")}).json()
    assert (entry["kind"], entry["symlink"], entry["hint"]) == ("directory", True, None)


def test_local_directory_judges_link_loops_from_the_tab_root(
    local: TestClient, dotfiles: Path
) -> None:
    home = dotfiles.parent
    by_name = {e["name"]: e for e in _listed(local, dotfiles, dotfiles)["entries"]}
    assert by_name["home-link"]["kind"] == "directory"
    inside = _listed(local, dotfiles / "home-link", dotfiles)["entries"]
    assert {e["name"] for e in inside} == {"dotfiles", "notes.md"}
    # 以 home 为根时，home/dotfiles/home-link 指回树根，是环。
    by_name = {e["name"]: e for e in _listed(local, dotfiles, home)["entries"]}
    assert (by_name["home-link"]["kind"], by_name["home-link"]["hint"]) == (
        "unavailable",
        "目录链接形成循环",
    )


def test_local_directory_rejects_a_root_that_is_not_an_ancestor(
    local: TestClient, dotfiles: Path
) -> None:
    listing = "/local-files/directory"
    sibling = dotfiles.parent / "notes.md"
    for root in (str(dotfiles / "home-link"), str(sibling.parent / "other"), "relative"):
        response = local.get(listing, params={"path": str(dotfiles), "root": root})
        assert response.status_code == 400, root
    assert local.get(listing, params={"path": str(dotfiles)}).status_code == 422


def test_local_directory_snapshot_is_not_reused_across_roots(
    local: TestClient, dotfiles: Path
) -> None:
    """换根后成环结论不同，旧根的分页游标不能接到新根上。"""
    (dotfiles / "a.md").write_text("a", encoding="utf-8")
    first = _listed(local, dotfiles, dotfiles, limit=1)
    assert first["next_cursor"]
    stale = local.get(
        "/local-files/directory",
        params={
            "path": str(dotfiles),
            "root": str(dotfiles.parent),
            "cursor": first["next_cursor"],
        },
    )
    assert stale.status_code == 409


def test_local_find_text_streams_matches(local: TestClient, outside: Path) -> None:
    version = local.get("/local-files/info", params={"path": str(outside)}).json()["version"]
    response = local.post(
        "/local-files/find-text",
        json={"path": str(outside), "query": "needle", "encoding": "utf-8", "version": version},
    )
    assert response.status_code == 200
    batches = [json.loads(line) for line in response.text.splitlines()]
    assert [match["offset"] for batch in batches for match in batch["matches"]] == [8]
    assert batches[-1]["complete"] is True


def test_local_resource_follows_workspace_resource_rules(local: TestClient, tmp_path: Path) -> None:
    picture = tmp_path / "pictures" / "red.png"
    picture.parent.mkdir()
    Image.new("RGB", (20, 10), "red").save(picture)
    info = local.get("/local-files/info", params={"path": str(picture)}).json()
    assert (info["kind"], info["width"], info["height"]) == ("image", 20, 10)
    url = "/local-files/resource"
    response = local.get(url, params={"path": str(picture), "version": info["version"]})
    assert response.status_code == 200
    assert response.content == picture.read_bytes()
    assert response.headers["Cache-Control"] == "private, max-age=31536000, immutable"
    partial = local.get(
        url,
        params={"path": str(picture), "version": info["version"]},
        headers={"Range": "bytes=0-3"},
    )
    assert (partial.status_code, partial.content) == (206, picture.read_bytes()[:4])
    assert local.get(url, params={"path": str(picture), "version": "stale"}).status_code == 409
    assert local.get(url, params={"path": str(picture)}).status_code == 422


def test_local_reads_system_cosir_and_rejects_relative_device_and_missing(
    local: TestClient, home: Path
) -> None:
    assert local.get("/local-files/info", params={"path": "notes.md"}).status_code == 400
    env = local.get("/local-files/info", params={"path": str(home / ".cosir" / ".env")})
    assert env.status_code == 200
    text = local.get(
        "/local-files/text",
        params={"path": str(home / ".cosir" / ".env"), "version": env.json()["version"]},
    )
    assert MARKER in text.json()["text"]
    for device in ("/dev/null", "/proc/self/environ"):
        assert local.get("/local-files/info", params={"path": device}).status_code == 400
    missing = local.get("/local-files/info", params={"path": str(home / "gone.md")})
    assert (missing.status_code, _code(missing)) == (404, "FILE_NOT_FOUND")


def test_local_watch_filters_and_reports_changes(home: Path, outside: Path) -> None:
    missing = outside.parent / "later.md"
    watched = WatchedPaths.for_location(
        LocalLocation("/"),
        [str(outside), str(missing), "relative.md", str(home / ".cosir" / ".env"), "/dev/null"],
    )
    assert watched.paths == tuple(
        sorted(
            {
                outside,
                missing,
                home / ".cosir" / ".env",
                paths.system_file_browser_visibility_file(),
            }
        )
    )
    assert watched.poll() is False
    missing.write_text("now here", encoding="utf-8")
    assert watched.poll() is True


def test_local_watch_endpoint_starts_with_ready(
    local: TestClient, outside: Path, monkeypatch
) -> None:
    """连上先推 ``ready``；把变化流换成立即结束的，长连接随之关闭，测试不必等轮询。"""
    registered: list[tuple[Path, ...]] = []

    async def no_changes(self):
        registered.append(self.paths)
        return
        yield

    monkeypatch.setattr(WatchedPaths, "changes", no_changes)
    response = local.post("/local-files/watch", json={"paths": [str(outside), "relative.md"]})
    assert response.status_code == 200
    assert [json.loads(line) for line in response.text.splitlines()] == [{"type": "ready"}]
    assert registered == [tuple(sorted({outside, paths.system_file_browser_visibility_file()}))]


# ── 设备名只在 Windows 上算设备 ────────────────────────────────────────────────

posix_only = skip_on("win32", reason="POSIX 上这些名字才是普通文件")


@posix_only
def test_posix_files_named_like_windows_devices_are_readable(
    client: TestClient, local: TestClient, home: Path
) -> None:
    (home / "src").mkdir()
    (home / "src" / "aux.c").write_text("int main(){}", encoding="utf-8")
    (home / "con.txt").write_text("hello", encoding="utf-8")
    (home / "nul").mkdir()
    (home / "nul" / "readme.md").write_text("inside nul dir", encoding="utf-8")
    for relative in ("src/aux.c", "con.txt", "nul/readme.md"):
        info = client.get("/workspaces/1/files/info", params={"path": relative})
        assert info.status_code == 200, (relative, info.text)
    listing = client.get("/workspaces/1/files/directory", params={"path": "nul"})
    assert [entry["name"] for entry in listing.json()["entries"]] == ["readme.md"]
    assert local.get("/local-files/info", params={"path": str(home / "con.txt")}).status_code == 200


@posix_only
def test_workspace_under_a_directory_named_aux_is_readable(tmp_path: Path, isolated_storage) -> None:
    """工作区根路径里某一段叫 ``aux`` 时，整个工作区的界面读取曾经全部被拒。"""
    root = tmp_path / "aux" / "project"
    root.mkdir(parents=True)
    (root / "main.py").write_text("print(1)", encoding="utf-8")
    get_workspace_crud().create("p", str(root))
    files = get_file_browser_service()
    app.dependency_overrides[get_file_browser_service] = lambda: files
    try:
        client = TestClient(app, headers=TRUSTED_HEADERS)
        assert client.get("/workspaces/1/files/info", params={"path": "main.py"}).status_code == 200
        listing = client.get("/workspaces/1/files/directory", params={"path": ""})
        assert [entry["name"] for entry in listing.json()["entries"]] == ["main.py"]
    finally:
        app.dependency_overrides.clear()
        files.close()


# ── 读不了的原因：不存在、没有权限、失效链接、成环各是各的 ──────────────────────

permission_semantics = requires_posix_permissions()


@contextmanager
def _mode(path: Path, mode: int) -> Iterator[None]:
    path.chmod(mode)
    try:
        yield
    finally:
        path.chmod(0o755)


@permission_semantics
def test_local_entry_reports_no_permission_like_info(local: TestClient, tmp_path: Path) -> None:
    """``entry`` 曾用 ``lexists`` 判存在，无权限被报成 404「本机没有」，而 ``info`` 对同一路径给 403。"""
    locked = tmp_path / "locked"
    locked.mkdir()
    target = locked / "secret.md"
    target.write_text("x", encoding="utf-8")
    with _mode(locked, 0):
        info = local.get("/local-files/info", params={"path": str(target)})
        entry = local.get("/local-files/entry", params={"path": str(target)})
    assert (info.status_code, entry.status_code) == (403, 403)


@permission_semantics
def test_readable_but_not_enterable_directory_lists_its_names(
    client: TestClient, local: TestClient, home: Path
) -> None:
    """能读名字、不能进入的目录（``r--``）曾整个列表 403；现在列出名字，每项标「没有访问权限」。"""
    folder = home / "noexec"
    folder.mkdir()
    (folder / "a.txt").write_text("a", encoding="utf-8")
    with _mode(folder, 0o444):
        workspace = client.get("/workspaces/1/files/directory", params={"path": "noexec"})
        machine = local.get(
            "/local-files/directory", params={"path": str(folder), "root": str(folder)}
        )
    for response in (workspace, machine):
        assert response.status_code == 200, response.text
        assert [(e["name"], e["kind"], e["hint"]) for e in response.json()["entries"]] == [
            ("a.txt", "unavailable", "没有访问权限")
        ]


@permission_semantics
def test_listing_tells_denied_broken_and_looping_links_apart(
    client: TestClient, home: Path, tmp_path: Path
) -> None:
    locked = tmp_path / "locked"
    locked.mkdir()
    (locked / "secret.md").write_text("x", encoding="utf-8")
    (home / "denied").symlink_to(locked / "secret.md")
    (home / "broken").symlink_to(home / "missing-target")
    (home / "loop-a").symlink_to(home / "loop-b")
    (home / "loop-b").symlink_to(home / "loop-a")
    with _mode(locked, 0):
        response = client.get("/workspaces/1/files/directory", params={"path": ""})
    entries = {entry["name"]: entry for entry in response.json()["entries"]}
    assert {name: (entries[name]["kind"], entries[name]["hint"]) for name in (
        "denied", "broken", "loop-a"
    )} == {
        "denied": ("unavailable", "没有访问权限"),
        "broken": ("unavailable", "链接已失效"),
        "loop-a": ("unavailable", "链接形成循环"),
    }
