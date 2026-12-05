"""设备与伪文件判定（``DeviceFiles``）：POSIX 按类型与伪文件树，Windows 按写法；名字表只有一份。

Windows 实现只看写法、不碰文件系统，所以在任何平台上都能直接构造它来测；POSIX 实现要真实的文件系统，
在 Windows 上跳过。
"""

from __future__ import annotations

import os
import shutil
import socket
import tempfile
from collections.abc import Callable
from pathlib import Path

import pytest

from app.core.permission.device_files import (
    DeviceFiles,
    PosixDeviceFiles,
    WindowsDeviceFiles,
)
from app.host_platform.host_platform import HostPlatform, PlatformId
from app.service.configuration.skills.skill_import import SkillImporter
from tests.platform_marks import cross_platform, skip_on

pytestmark = cross_platform

posix_only = skip_on("win32", reason="POSIX 文件类型与伪文件树")


@pytest.mark.parametrize(
    ("platform", "expected"),
    [("win32", WindowsDeviceFiles), ("darwin", PosixDeviceFiles), ("linux", PosixDeviceFiles)],
)
def test_current_follows_the_host_platform(
    use_platform: Callable[[PlatformId], HostPlatform], platform: PlatformId, expected: type
) -> None:
    use_platform(platform)
    assert type(DeviceFiles.current()) is expected


# ── Windows：按写法 ───────────────────────────────────────────────────────────


@pytest.mark.parametrize(
    "path",
    [
        r"C:\ws\nul",
        r"C:\ws\nul.txt",
        r"C:\ws\NUL.tar.gz",
        r"C:\ws\con .md",
        r"C:\ws\aux.",
        r"C:\ws\COM1:",
        r"C:\ws\com9.log",
        r"C:\ws\LPT¹",
        r"C:\ws\COM³.txt",
        r"C:\ws\CONIN$",
        r"C:\ws\conout$.txt",
        r"C:\ws\nul" "\\",
        "C:/ws/prn.txt",
        "nul",
        r"\\.\pipe\cosir",
        r"\\?\GLOBALROOT\Device\HarddiskVolume1\x",
        r"\\.\PhysicalDrive0",
        r"\\.\C:",
        r"\??\pipe\cosir",
        "//./pipe/cosir",
    ],
)
def test_windows_rejects_device_names_and_device_namespaces(path: str) -> None:
    assert WindowsDeviceFiles().reaches_device(path)


@pytest.mark.parametrize(
    "path",
    [
        r"C:\aux\project\main.py",
        r"C:\ws\nul\readme.md",
        r"C:\ws\src\aux2.c",
        r"C:\ws\console.log",
        r"C:\ws\com10.txt",
        r"C:\ws\COM0",
        r"\\?\C:\ws\a.txt",
        r"\\.\C:\ws\a.txt",
        r"\\?\UNC\server\share\a.txt",
        r"\\server\share\a.txt",
        "C:/ws/a.txt",
    ],
)
def test_windows_allows_regular_paths_including_device_named_ancestors(path: str) -> None:
    assert not WindowsDeviceFiles().reaches_device(path)


def test_skill_import_rejects_names_that_are_devices_on_any_platform() -> None:
    """名字表只有一份：Skill 导入判「能不能在任何平台建出」，POSIX 上照样拒。"""
    for name in ("docs/CONIN$.md", "COM¹.txt", "aux.c"):
        with pytest.raises(ValueError):
            SkillImporter._relative_import_path(name)
    assert SkillImporter._relative_import_path("docs/console.md").name == "console.md"


# ── POSIX：按类型与伪文件树 ──────────────────────────────────────────────────


@posix_only
def test_posix_allows_files_named_like_windows_devices(tmp_path: Path) -> None:
    (tmp_path / "aux.c").write_text("x", encoding="utf-8")
    (tmp_path / "con.txt").write_text("x", encoding="utf-8")
    (tmp_path / "nul").mkdir()
    devices = PosixDeviceFiles()
    for path in ("aux.c", "con.txt", "nul", "nul/new.md", "COM1:"):
        assert not devices.reaches_device(tmp_path / path), path


@posix_only
def test_posix_does_not_take_a_missing_path_for_a_device(tmp_path: Path) -> None:
    """写新文件时目标还不存在：``stat`` 失败不算设备。"""
    assert not PosixDeviceFiles().reaches_device(tmp_path / "missing" / "new.txt")


@posix_only
@pytest.mark.parametrize(
    "path",
    ["/dev/null", "/dev/tty", "/dev/fd/3", "/dev/ttys000", "/dev", "/proc/self/environ", "/sys/kernel"],
)
def test_posix_rejects_the_pseudo_file_trees_whole(path: str) -> None:
    assert PosixDeviceFiles().reaches_device(path)


@posix_only
def test_posix_rejects_fifos_sockets_and_links_to_devices(tmp_path: Path) -> None:
    fifo = tmp_path / "pipe.txt"
    os.mkfifo(fifo)
    link = tmp_path / "null-link"
    link.symlink_to("/dev/null")
    # 套接字路径有长度上限（macOS 104 字节），pytest 的临时目录太深，放到 /tmp 下。
    short = Path(tempfile.mkdtemp(dir="/tmp"))
    sock = short / "s.sock"
    listener = socket.socket(socket.AF_UNIX)
    try:
        listener.bind(str(sock))
        devices = PosixDeviceFiles()
        assert devices.reaches_device(fifo)
        assert devices.reaches_device(link)
        assert devices.reaches_device(sock)
    finally:
        listener.close()
        shutil.rmtree(short)


@posix_only
def test_opened_handle_must_be_a_regular_file_outside_pseudo_trees(tmp_path: Path) -> None:
    regular = tmp_path / "aux.c"
    regular.write_text("x", encoding="utf-8")
    with open(regular, "rb") as handle:
        assert not DeviceFiles.rejects_opened(handle.fileno())
    with open("/dev/null", "rb") as handle:
        assert DeviceFiles.rejects_opened(handle.fileno())
