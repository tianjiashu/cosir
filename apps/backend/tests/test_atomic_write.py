"""原子写：越界拒写、失败不留半截文件或临时文件、保留目标原有的换行与 BOM。

写入边界归 ``app.common.atomic_write``，所以直接测它，不借某个文件工具。
"""

import pathlib

import pytest

from app.common import atomic_write
from app.common.atomic_write import atomic_write_text, detect_line_ending


def _leftovers(directory: pathlib.Path) -> list[str]:
    return [p.name for p in directory.iterdir() if p.name.startswith(".tmp_write_")]


def test_refuses_a_path_outside_the_containment_root(tmp_path: pathlib.Path) -> None:
    root = tmp_path / "root"
    root.mkdir()
    outside = tmp_path / "outside.txt"
    outside.write_bytes(b"keep\n")

    with pytest.raises(OSError):
        atomic_write_text(outside, "clobbered\n", containment_root=root)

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
        atomic_write_text(target, "new\n")

    assert target.read_bytes() == b"original\n"
    assert _leftovers(tmp_path) == []


@pytest.mark.parametrize(
    ("original", "content", "written"),
    [
        (b"a\r\nb\r\n", "a\nB\n", b"a\r\nB\r\n"),
        (b"\xef\xbb\xbfa\nb\n", "a\nB\n", b"\xef\xbb\xbfa\nB\n"),
        (b"\xef\xbb\xbfa\nb\n", "﻿a\nB\n", b"\xef\xbb\xbfa\nB\n"),
    ],
)
def test_keeps_the_targets_line_ending_and_exactly_one_bom(
    tmp_path: pathlib.Path, original: bytes, content: str, written: bytes
) -> None:
    target = tmp_path / "m.txt"
    target.write_bytes(original)

    atomic_write_text(target, content)

    assert target.read_bytes() == written


@pytest.mark.parametrize(
    ("text", "eol"),
    [("a\r\nb\r\n", "\r\n"), ("a\nb\n", "\n"), ("", "\n"), ("a\rb", "\n")],
)
def test_line_ending_detector_matches_the_writer(text: str, eol: str) -> None:
    assert detect_line_ending(text) == eol
