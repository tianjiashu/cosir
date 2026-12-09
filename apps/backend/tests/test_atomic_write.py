"""原子写：越界拒写、失败不留半截文件或临时文件。

写入边界归 ``app.common.atomic_write``，所以直接测它，不借某个文件工具；保留原文件的换行与 BOM 是文件工具
的语义（``FileLines``），由 ``test_file_original_text.py`` 守着。
"""

import pathlib

import pytest

from app.common import atomic_write
from app.common.atomic_write import atomic_write_bytes


def _leftovers(directory: pathlib.Path) -> list[str]:
    return [p.name for p in directory.iterdir() if p.name.startswith(".tmp_write_")]


def test_refuses_a_path_outside_the_containment_root(tmp_path: pathlib.Path) -> None:
    root = tmp_path / "root"
    root.mkdir()
    outside = tmp_path / "outside.txt"
    outside.write_bytes(b"keep\n")

    with pytest.raises(OSError):
        atomic_write_bytes(outside, b"clobbered\n", containment_root=root)

    assert outside.read_bytes() == b"keep\n"


@pytest.mark.parametrize("failing", ["fsync", "replace"])
def test_a_failed_write_keeps_the_original_and_leaves_no_temp_file(
    tmp_path: pathlib.Path, monkeypatch: pytest.MonkeyPatch, failing: str
) -> None:
    target = tmp_path / "m.txt"
    target.write_bytes(b"original\n")

    def explode(*_args: object) -> None:
        raise OSError(f"simulated {failing} failure")

    monkeypatch.setattr(atomic_write.os, failing, explode)
    with pytest.raises(OSError):
        atomic_write_bytes(target, b"new\n")

    assert target.read_bytes() == b"original\n"
    assert _leftovers(tmp_path) == []
