"""文件工具保留原文：编辑只动命中范围的字节，覆盖写跟随原文件格式，行号处处与 ``read_file`` 一致。

曾经 ``edit_file`` 以通用换行读入、写回时按前 8 KB 猜一种行尾套到全文：只改一行，孤立的 ``\\r``、CRLF / LF
混排、8 KB 之后才出现的 CRLF 统统被改掉。规则的唯一落点是 ``FileLines``（模型看到的 ``text`` ↔ 磁盘原文）。
"""

from __future__ import annotations

from collections.abc import Iterator
from pathlib import Path
from typing import TextIO

import pytest

from app.core.tool.schemas import ToolExecutionContext
from app.tools.file_system.file_lines import FileLines
from app.tools.tool_handler.file.edit_file import EditFileTool
from app.tools.tool_handler.file.file_edit.file_diff import FileDiffResult, format_git_diff
from app.tools.tool_handler.file.file_edit.text_match import TextMatchError, locate_exact
from app.tools.tool_handler.file.read_file import ReadFileTool
from app.tools.tool_handler.file.write_file import WriteFileTool
from tests.file_knowledge_support import with_workspace_reads

_SHAPES = [
    b"",
    b"\n",
    b"\r",
    b"\r\n",
    b"a\nb\nc",
    b"a\r\nb\r\nc\r\n",
    b"a\rb\rc\r",
    b"a\rb\nc\r\nd",
    b"a\r\r\nb\n",
    b"\xef\xbb\xbf",
    b"\xef\xbb\xbfa\r\nb",
    b"u\xe2\x80\xa8v\x0cw\nx\x0by\xc2\x85z\n",
    b"x" * 8191 + b"\r\nafter-boundary\r",
]


def _ctx(root: Path) -> ToolExecutionContext:
    return with_workspace_reads(
        ToolExecutionContext(
            session_id=1, workspace_id=1, workspace_root=root, step_id="s", run_id=1, turn=1, tool_call_id="c"
        )
    )


def _edit(root: Path, **kwargs):
    return EditFileTool().execute(execution_context=_ctx(root), **kwargs)


def _write(root: Path, path: str, content: str):
    return WriteFileTool().execute(path=path, content=content, execution_context=_ctx(root))


# ---------------------------------------------------------------- FileLines：原文与模型文本的对应


@pytest.mark.parametrize("data", _SHAPES)
def test_reading_then_encoding_gives_back_the_exact_bytes(tmp_path: Path, data: bytes) -> None:
    target = tmp_path / "f.txt"
    target.write_bytes(data)

    read = FileLines.read(target)
    with target.open("rb") as file:
        streamed = tuple(FileLines.iterate(file))

    assert read.encoded() == data
    assert FileLines.from_text(data.decode("utf-8")).encoded() == data
    assert streamed == read.lines
    assert read.text.split("\n")[: len(read.lines)] == list(read.lines)


def test_text_is_what_read_file_shows(tmp_path: Path) -> None:
    (tmp_path / "f.txt").write_bytes(b"\xef\xbb\xbfa\rb\r\nc\nd")

    lines = FileLines.read(tmp_path / "f.txt")
    shown = ReadFileTool().execute("f.txt", _ctx(tmp_path)).content or ""

    assert lines.text == "a\nb\nc\nd"
    assert [line.split("→", 1)[1] for line in shown.splitlines() if "→" in line] == ["a", "b", "c", "d"]


@pytest.mark.parametrize(
    ("raw", "old", "new", "expected"),
    [
        # 命中整行连同它的换行：原文整个 \r\n 被换掉，新换行跟随这一行。
        ("a\r\nb\r\nc\r\n", "b\n", "B\n", "a\r\nB\r\nc\r\n"),
        # 只命中换行本身：\r\n 不会被拆成半个。
        ("a\r\nb", "\n", " ", "a b"),
        # 混排：插进 LF 段的仍是 LF，CRLF 段的仍是 CRLF。
        ("a\r\nb\nc\r\n", "b", "b1\nb2", "a\r\nb1\nb2\nc\r\n"),
        ("a\r\nb\nc\r\n", "c", "c1\nc2", "a\r\nb\nc1\r\nc2\r\n"),
        # 老式 Mac 行尾。
        ("a\rb\r", "a\nb", "A\nB\nC", "A\rB\rC\r"),
        # 末行没有换行：取全文最多的那种。
        ("a\r\nb\r\nz", "z", "y\nz", "a\r\nb\r\ny\r\nz"),
        # 全文没有换行：用 \n。
        ("only", "only", "one\ntwo", "one\ntwo"),
        # BOM 在命中范围之外，原样保留；模型写的 \r\n 也换成这一行的终止符。
        ("\ufeffa\nb\n", "a", "x\r\ny", "\ufeffx\ny\nb\n"),
        # 孤立的 \r 是模型有意写的，原样保留。
        ("a\nb\n", "b", "1\r2", "a\n1\r2\n"),
    ],
)
def test_replacement_touches_only_the_matched_range(raw: str, old: str, new: str, expected: str) -> None:
    lines = FileLines.from_text(raw)

    edited = lines.replaced(locate_exact(lines.text, old), new)

    assert edited.encoded() == expected.encode("utf-8")


def test_replace_all_follows_each_matchs_own_line_ending() -> None:
    lines = FileLines.from_text("x\r\nx\nx\r")

    edited = lines.replaced(locate_exact(lines.text, "x", replace_all=True), "p\nq")

    assert edited.encoded() == b"p\r\nq\r\np\nq\np\rq\r"


@pytest.mark.parametrize(
    ("raw", "content", "expected"),
    [
        (b"a\r\nb\r\n", "x\ny\n", b"x\r\ny\r\n"),
        # 混排按多数；不再是「前 8 KB 出现过 CRLF 就全 CRLF」。
        (b"a\r\nb\nc\nd\n", "x\ny\n", b"x\ny\n"),
        (b"x\n" * 4100 + b"a\r\nb\r\n", "x\ny\n", b"x\ny\n"),
        (b"a\rb\r", "x\ny\n", b"x\ry\r"),
        # BOM 跟随原文件：原来有就补上，原来没有就去掉。
        (b"\xef\xbb\xbfa\n", "x\n", b"\xef\xbb\xbfx\n"),
        (b"a\n", "\ufeffx\n", b"x\n"),
        # 原文件没有换行：没有格式可跟随，按模型给的写。
        (b"single", "x\r\ny\n", b"x\r\ny\n"),
    ],
)
def test_whole_replacement_takes_the_original_files_format(raw: bytes, content: str, expected: bytes) -> None:
    assert FileLines.from_text(raw.decode("utf-8")).conformed(content).encoded() == expected


# ---------------------------------------------------------------- edit_file：命中范围以外一字不动


@pytest.mark.parametrize(
    ("before", "after"),
    [
        (b"a\nb\rc\nTARGET\n", b"a\nb\rc\nDONE\n"),
        (b"a\rb\rTARGET\r", b"a\rb\rDONE\r"),
        (b"a\r\nb\rc\r\nTARGET\r\n", b"a\r\nb\rc\r\nDONE\r\n"),
        (b"a\r\nb\nTARGET\n", b"a\r\nb\nDONE\n"),
        (b"x\n" * 5000 + b"y\r\nTARGET\n", b"x\n" * 5000 + b"y\r\nDONE\n"),
        (b"10%\r50%\r100%\nTARGET\n", b"10%\r50%\r100%\nDONE\n"),
        (b"\xef\xbb\xbfTARGET\r\n", b"\xef\xbb\xbfDONE\r\n"),
    ],
    ids=["lone-cr-in-lf", "classic-mac", "lone-cr-in-crlf", "mixed", "crlf-after-8k", "progress-bar", "bom"],
)
def test_edit_file_changes_only_the_matched_bytes(tmp_path: Path, before: bytes, after: bytes) -> None:
    target = tmp_path / "f.txt"
    target.write_bytes(before)

    observation = _edit(tmp_path, path="f.txt", old_string="TARGET", new_string="DONE")

    assert observation.status == "success", observation.content
    assert target.read_bytes() == after


def test_old_string_copied_from_read_file_matches_across_a_lone_cr(tmp_path: Path) -> None:
    """read_file 把孤立的 \\r 显示成换行，模型照抄的多行 old_string 用 \\n，必须命中，替换后原终止符不变。"""
    target = tmp_path / "log.txt"
    target.write_bytes(b"start\n10%\r100%\nend\n")
    shown = ReadFileTool().execute("log.txt", _ctx(tmp_path)).content or ""
    copied = "\n".join([line.split("→", 1)[1] for line in shown.splitlines() if "→" in line][1:3])

    observation = _edit(tmp_path, path="log.txt", old_string=copied, new_string="10%\n50%\n100%")

    assert copied == "10%\n100%"
    assert observation.status == "success", observation.content
    assert target.read_bytes() == b"start\n10%\r50%\r100%\nend\n"


def test_edit_file_shows_the_diff_of_what_the_model_sees(tmp_path: Path) -> None:
    (tmp_path / "f.txt").write_bytes(b"a\r\nb\r\n")

    observation = _edit(tmp_path, path="f.txt", old_string="b", new_string="B")

    patch = observation.display_data["changes"][0]["patch"]
    assert "-b\n+B\n" in patch and "\r" not in patch


def _change_during_read(monkeypatch: pytest.MonkeyPatch, target: Path, outside: bytes) -> None:
    original = FileLines._split

    def split_then_change(stream: TextIO) -> Iterator[tuple[str, str]]:
        target.write_bytes(outside)
        yield from original(stream)

    monkeypatch.setattr(FileLines, "_split", staticmethod(split_then_change))


@pytest.mark.parametrize("tool", ["edit", "write"])
def test_a_change_after_the_check_is_not_overwritten(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, tool: str
) -> None:
    """写前检查之后、读到内容之前被终端等改掉：拒绝写入，保留别人的改动。"""
    target = tmp_path / "f.txt"
    target.write_bytes(b"mine\n")
    context = _ctx(tmp_path)
    _change_during_read(monkeypatch, target, b"theirs, longer\n")

    if tool == "edit":
        observation = EditFileTool().execute(
            execution_context=context, path="f.txt", old_string="mine", new_string="ours"
        )
    else:
        observation = WriteFileTool().execute(path="f.txt", content="ours\n", execution_context=context)

    assert observation.status == "error"
    assert "changed while this call was preparing to write it" in (observation.content or "")
    assert target.read_bytes() == b"theirs, longer\n"


# ---------------------------------------------------------------- write_file：覆盖跟随原格式，新建按原样


def test_write_file_overwrite_follows_the_majority_line_ending(tmp_path: Path) -> None:
    target = tmp_path / "f.txt"
    target.write_bytes(b"x" * 100 + b"\n" + (b"y" * 100 + b"\r\n") * 90)

    observation = _write(tmp_path, "f.txt", "one\ntwo\n")

    assert observation.status == "success", observation.content
    assert target.read_bytes() == b"one\r\ntwo\r\n"


def test_write_file_creates_new_files_exactly_as_given(tmp_path: Path) -> None:
    observation = _write(tmp_path, "new.txt", "a\r\nb\nc")

    assert observation.status == "success", observation.content
    assert (tmp_path / "new.txt").read_bytes() == b"a\r\nb\nc"


# ---------------------------------------------------------------- 行号：提示与 diff 都按 FileLines 的切法


def test_closest_lines_hint_numbers_lines_like_read_file() -> None:
    """\\f、\\u2028 不是换行：splitlines 曾把它们断开，提示里的行号就比 read_file 多。"""
    content = FileLines.from_text("page\x0cbreak\nsep arator\nvalue = compute()\n").text

    with pytest.raises(TextMatchError) as raised:
        locate_exact(content, "value = compute(  )")

    assert "3→value = compute()" in str(raised.value)


def test_diff_hunks_number_lines_like_read_file(tmp_path: Path) -> None:
    before = "a\x0cb\nc d\ne\n"
    after = "a\x0cb\nc d\nE\n"

    patch = format_git_diff(FileDiffResult(path="f", resolved=tmp_path / "f", status="modified", before=before, after=after))

    assert "@@ -1,3 +1,3 @@" in patch
    assert "-e\n+E\n" in patch


@pytest.mark.parametrize(
    ("before", "old", "new"),
    [
        (b"a\rX\nb", "X", ""),
        (b"\rX\n", "X", ""),
        (b"x\ry\n", "y", "\nz"),
        (b"a\rb\n", "a\nb", "X\n"),
    ],
)
def test_an_edit_that_would_merge_a_bare_cr_with_a_lf_is_refused(
    tmp_path: Path, before: bytes, old: str, new: str
) -> None:
    """拼接处孤立的 \\r 紧接 \\n 会被读成一个 \\r\\n，少一行；不动范围外就避免不了，拒绝并让模型带上相邻换行。"""
    target = tmp_path / "f.txt"
    target.write_bytes(before)

    observation = _edit(tmp_path, path="f.txt", old_string=old, new_string=new)

    assert observation.status == "error"
    assert "Include the adjacent line" in (observation.content or "")
    assert target.read_bytes() == before


def test_including_the_adjacent_line_break_makes_the_merging_edit_work(tmp_path: Path) -> None:
    target = tmp_path / "f.txt"
    target.write_bytes(b"a\rX\nb")

    observation = _edit(tmp_path, path="f.txt", old_string="a\nX\n", new_string="a\n\n")

    assert observation.status == "success", observation.content
    assert FileLines.read(target).text == "a\n\nb"


def test_a_mid_file_bom_character_reaching_the_start_is_kept_as_written() -> None:
    """字节正是模型要的：读规则把开头的 U+FEFF 当 BOM 不显示，不算对不上。"""
    lines = FileLines.from_text("x﻿y")

    assert lines.replaced(locate_exact(lines.text, "x"), "").encoded() == b"\xef\xbb\xbfy"
