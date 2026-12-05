"""宿主平台事实：三个平台的纯写法事实在任何宿主上都能核对，真实机制只在真实平台上跑。"""

from __future__ import annotations

import os
from collections.abc import Callable
from pathlib import Path

import pytest

from app.host_platform.host_platform import AbsolutePathText, HostPlatform, PlatformId
from app.host_platform.windows_platform import WindowsPlatform
from tests.platform_marks import cross_platform, only_on

pytestmark = cross_platform

WINDOWS = HostPlatform.of("win32")
MAC = HostPlatform.of("darwin")
LINUX = HostPlatform.of("linux")


def test_each_platform_is_one_singleton_and_unknown_falls_back_to_linux() -> None:
    assert HostPlatform.of("win32") is WINDOWS
    assert HostPlatform.of("freebsd14") is LINUX
    assert HostPlatform.of("cygwin") is LINUX
    assert HostPlatform.current() is HostPlatform.native()


def test_use_platform_switches_current_but_not_native(
    use_platform: Callable[[PlatformId], HostPlatform],
) -> None:
    native = HostPlatform.native()
    assert use_platform("win32") is WINDOWS
    assert HostPlatform.current() is WINDOWS
    assert HostPlatform.native() is native


@pytest.mark.parametrize(
    ("raw", "expected"),
    [
        ("c:\\Users\\me\\..\\x", AbsolutePathText("C:", "/Users/x")),
        ("C:/a/b/", AbsolutePathText("C:", "/a/b")),
        ("C:\\", AbsolutePathText("C:", "/")),
        ("\\\\Server\\Share\\dir", AbsolutePathText("//Server/Share", "/dir")),
    ],
)
def test_windows_absolute_path_text(raw: str, expected: AbsolutePathText) -> None:
    assert WINDOWS.absolute_path(raw) == expected


@pytest.mark.parametrize("raw", ["relative\\x", "\\no-drive", "C:relative", ""])
def test_windows_rejects_paths_without_a_definite_location(raw: str) -> None:
    with pytest.raises(ValueError, match="absolute"):
        WINDOWS.absolute_path(raw)


@pytest.mark.parametrize(
    ("raw", "text", "is_root"),
    [("//a/./b/../c", "/a/c", False), ("/", "/", True), ("///", "/", True)],
)
@pytest.mark.parametrize("platform", [MAC, LINUX])
def test_posix_absolute_path_text(
    platform: HostPlatform, raw: str, text: str, is_root: bool
) -> None:
    absolute = platform.absolute_path(raw)
    assert (absolute.text, absolute.is_root) == (text, is_root)


def test_roots_on_windows() -> None:
    assert WINDOWS.absolute_path("C:\\").is_root
    assert WINDOWS.absolute_path("\\\\server\\share").is_root
    assert not WINDOWS.absolute_path("C:\\x").is_root


@pytest.mark.parametrize("platform", [MAC, LINUX])
def test_posix_rejects_relative(platform: HostPlatform) -> None:
    with pytest.raises(ValueError, match="absolute"):
        platform.absolute_path("C:\\x")


def test_case_rules_mac_and_windows_fold_linux_exact() -> None:
    assert MAC.fold_case("/Users/Me") == WINDOWS.fold_case("/users/me") == "/users/me"
    assert LINUX.fold_case("/Users/Me") == "/Users/Me"


@pytest.mark.parametrize(
    ("name", "device"),
    [
        ("nul", True),
        ("NUL.txt", True),
        ("COM1:", True),
        ("con .md", True),
        ("lpt¹", True),
        ("aux.c", True),
        ("nullable", False),
        ("com10", False),
        ("readme.md", False),
    ],
)
def test_windows_device_names_are_a_pure_rule(name: str, device: bool) -> None:
    assert WindowsPlatform.is_device_name(name) is device


def test_fixed_facts() -> None:
    assert [p.display_name for p in (MAC, WINDOWS, LINUX)] == ["macOS", "Windows", "Linux"]
    assert WINDOWS.separators == ("\\", "/") and MAC.separators == LINUX.separators == ("/",)
    assert WINDOWS.pseudo_file_tree_roots == ()
    assert (
        WINDOWS.command_interpreter({"COMSPEC": " C:\\Windows\\cmd.exe "}) == "C:\\Windows\\cmd.exe"
    )
    assert WINDOWS.login_shell() is None


def test_native_only_mechanisms_refuse_on_another_platform() -> None:
    other = WINDOWS if not HostPlatform.native().windows else MAC
    with pytest.raises(NotImplementedError):
        other.canonical_path_of(0)


def test_native_directory_handle_and_canonical_path(tmp_path: Path) -> None:
    native = HostPlatform.native()
    (tmp_path / "child.txt").write_text("x")
    descriptor = native.open_directory(tmp_path)
    try:
        assert native.fold_case(str(native.canonical_path_of(descriptor))) == native.fold_case(
            str(native.canonical_path(tmp_path))
        )
        with os.scandir(native.scandir_target(descriptor)) as entries:
            assert [entry.name for entry in entries] == ["child.txt"]
    finally:
        os.close(descriptor)
    native.sync_directory(tmp_path)
    assert not native.is_directory_reparse_point(tmp_path)


@only_on("darwin", reason="大小写不同的写法只在 macOS 默认卷上指向同一对象")
def test_mac_canonical_path_takes_the_on_disk_case(tmp_path: Path) -> None:
    (tmp_path / "Real.txt").write_text("x")
    assert MAC.canonical_path(tmp_path / "REAL.TXT").name == "Real.txt"
