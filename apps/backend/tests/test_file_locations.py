"""文件浏览位置的两种实现：写法校验、存在语义、展示写法、树根与快照作用域。"""

from pathlib import Path, PureWindowsPath

import pytest

from app.service.depends import get_workspace_crud
from app.service.file_browser.location.local_location import LocalLocation
from app.service.file_browser.location.workspace_location import WorkspaceLocation
from tests.platform_marks import skip_on


@pytest.fixture
def root(tmp_path: Path, isolated_storage) -> Path:
    path = (tmp_path / "workspace").resolve()
    (path / "docs").mkdir(parents=True)
    (path / "docs" / "a.md").write_text("a")
    get_workspace_crud().create("demo", str(path))
    return path


def test_workspace_location_resolves_relative_paths_under_the_root(root: Path) -> None:
    location = WorkspaceLocation(1, "docs/a.md")
    assert location.target() == root / "docs" / "a.md"
    assert location.display(location.target()) == "docs/a.md"
    assert location.tree_root() == root
    assert location.scope() == "workspace:1"
    assert location.watch_anchors() == frozenset({root})
    assert WorkspaceLocation(1).display(root) == "."


@pytest.mark.parametrize("relative", ["../escape", "a/../b", "/absolute", "a\x00b"])
def test_workspace_location_rejects_paths_outside_its_written_form(root: Path, relative) -> None:
    with pytest.raises(ValueError):
        WorkspaceLocation(1, relative).literal()


def test_workspace_location_tells_missing_file_from_missing_workspace(root: Path) -> None:
    missing = WorkspaceLocation(1, "docs/later.md")
    # 轮询要盯还没出现的路径：字面位置不检查存在，读取才要求存在。
    assert missing.literal() == root / "docs" / "later.md"
    with pytest.raises(FileNotFoundError):
        missing.target()
    with pytest.raises(KeyError):
        WorkspaceLocation(99, "docs/a.md").target()
    # 构造不碰数据库：作用域不需要工作区存在（删除工作区时按它作废快照）。
    assert WorkspaceLocation(99).scope() == "workspace:99"


def test_workspace_location_at_shares_the_root_read_once(root: Path, monkeypatch) -> None:
    location = WorkspaceLocation(1)
    assert location.root == root
    monkeypatch.setattr(
        "app.service.file_browser.location.workspace_location.get_workspace_crud",
        lambda: pytest.fail("同一来源的兄弟位置不应再读工作区记录"),
    )
    assert location.at("docs").literal() == root / "docs"


def test_local_location_normalizes_without_resolving_links_or_checking_existence(
    tmp_path: Path,
) -> None:
    location = LocalLocation(f"{tmp_path}/./sub/../gone.md")
    assert location.target() == tmp_path / "gone.md"
    assert location.display(location.target()) == (tmp_path / "gone.md").as_posix()
    assert location.watch_anchors() == frozenset()
    # 没带树根时以路径自身为根（``entry`` 打开的标签以它为根）。
    assert location.tree_root() == tmp_path / "gone.md"


@pytest.mark.parametrize("raw", ["relative.md", "", "/a\x00b"])
def test_local_location_rejects_non_absolute_paths(raw: str) -> None:
    with pytest.raises(ValueError):
        LocalLocation(raw).literal()


@skip_on("win32", reason="POSIX 设备路径")
def test_local_location_rejects_devices() -> None:
    with pytest.raises(ValueError):
        LocalLocation("/dev/null").target()


def test_local_location_tree_root_must_be_an_ancestor(tmp_path: Path) -> None:
    inner = tmp_path / "a" / "b"
    location = LocalLocation(str(inner), str(tmp_path))
    assert location.tree_root() == tmp_path
    assert location.scope() == f"local:{tmp_path.as_posix()}"
    assert location.at(str(inner / "c")).tree_root() == tmp_path
    for root in (str(inner / "c"), str(tmp_path / "other"), "relative"):
        with pytest.raises(ValueError):
            LocalLocation(str(inner), root).tree_root()


def test_local_display_uses_forward_slashes_for_windows_paths() -> None:
    """本机路径一律 ``as_posix()`` 显示（与 ``entry``、目录列表一致）：Windows 上 info 曾回 ``C:\\…``。"""
    assert LocalLocation("/").display(PureWindowsPath("C:\\Users\\me\\a.md")) == "C:/Users/me/a.md"
