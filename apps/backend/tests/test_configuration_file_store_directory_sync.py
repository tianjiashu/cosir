"""配置文件与通用原子写的目录同步：只在能 fsync 目录的平台做，同步失败不把已成功的替换 / 删除报成失败。

曾经的缺陷：``delete_file`` 在 unlink 成功后对目录 ``os.open`` + fsync，Windows 打不开目录，删除配置文件被
误报为失败（文件其实已删）。
"""

from __future__ import annotations

import logging
from pathlib import Path

import pytest

from app.host_platform.host_platform import HostPlatform
from app.service.configuration import file_store
from app.common.atomic_write import atomic_write_text
from tests.platform_marks import cross_platform

pytestmark = cross_platform


def _failing_sync(_path: object) -> None:
    raise PermissionError(13, "directory cannot be opened")


def test_delete_succeeds_when_directory_sync_fails(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, caplog: pytest.LogCaptureFixture
) -> None:
    target = tmp_path / "config.json"
    target.write_text("{}", encoding="utf-8")
    monkeypatch.setattr(HostPlatform.current(), "sync_directory", _failing_sync)
    caplog.set_level(logging.WARNING)

    file_store.delete_file(target, root=tmp_path)

    assert not target.exists()
    assert any(r.getMessage() == "configuration_directory_fsync_failed" for r in caplog.records)


def test_write_succeeds_when_directory_sync_fails(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    target = tmp_path / "config.json"
    monkeypatch.setattr(HostPlatform.current(), "sync_directory", _failing_sync)

    file_store.write_text_atomic(target, "{}\n", root=tmp_path)
    atomic_write_text(tmp_path / "other.txt", "x")

    assert target.read_text(encoding="utf-8") == "{}\n"
    assert (tmp_path / "other.txt").read_text(encoding="utf-8") == "x"


def test_windows_never_opens_the_directory_to_sync_it(
    tmp_path: Path, use_platform, monkeypatch: pytest.MonkeyPatch
) -> None:
    """Windows 不能以 ``os.open`` 打开目录：目录同步不做，删除与写入都不碰目录句柄。"""

    use_platform("win32")
    opened: list[str] = []
    real_open = file_store.os.open

    def tracking_open(path, flags, *args, **kwargs):
        opened.append(str(path))
        return real_open(path, flags, *args, **kwargs)

    monkeypatch.setattr(file_store.os, "open", tracking_open)
    target = tmp_path / "config.json"
    target.write_text("{}", encoding="utf-8")

    file_store.delete_file(target, root=tmp_path)

    assert not target.exists()
    assert str(tmp_path) not in opened
