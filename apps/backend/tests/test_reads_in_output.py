"""对抗测试：终端输出里认出文件原文（``ReadsInOutput`` / ``FileLines`` / ``CommandPathWords``）。

按需求不变量而不是实现 docstring 判定：宁漏勿错——认不出可以，认错（模型没看到却记成读过、没看全却记成
整读）不行；行号与总行数在 ``read_file``、``search_content`` 与终端比对三处一致；永不抛异常。
"""

from __future__ import annotations

import io
import os
from collections.abc import Callable, Iterator, Sequence
from pathlib import Path
from typing import BinaryIO

import pytest

from app.common.host_platform import HostPlatform
from app.common.path import system_cosir as paths
from app.core.tool.schemas import ToolExecutionContext
from app.tools.file_system.facts.file_facts import FileFacts
from app.tools.file_system.facts.file_read import FileRead
from app.tools.file_system.file_lines import FileLines
from app.tools.file_system.knowledge import FileKnowledge
from app.tools.file_system.reads_in_output import OutputSegment, ReadsInOutput
from app.tools.shell.command_path_words import CommandPathWords
from app.tools.tool_handler.file.read_file import ReadFileTool
from app.tools.tool_handler.file.search_content import SearchContentTool
from tests.platform_marks import requires_posix_permissions


def _ctx(workspace: Path) -> ToolExecutionContext:
    return ToolExecutionContext(
        step_id="s", session_id=1, workspace_id=1, workspace_root=workspace, run_id=1, turn=1
    )


def _find(
    tmp_path: Path,
    shown: Sequence[str],
    *words: str | Path,
    cwd: Path | None = None,
    complete: bool = False,
) -> tuple[FileRead, ...]:
    """一条命令的输出段；``complete`` 默认假：只有专测「完整输出恰好是小文件」的用例才打开。"""
    segment = OutputSegment(
        lines=tuple(shown), complete=complete, words=tuple(str(word) for word in words), cwd=cwd or tmp_path
    )
    return ReadsInOutput.find([segment], workspace_root=tmp_path)


def _numbered(count: int, prefix: str = "line") -> list[str]:
    return [f"{prefix} {index} = compute({index})" for index in range(1, count + 1)]


def _write_lines(path: Path, lines: Sequence[str], *, newline: str = "\n") -> Path:
    path.write_bytes((newline.join(lines) + newline).encode("utf-8"))
    return path


def _knowledge(*read_groups: Sequence[FileRead], workspace: Path) -> FileKnowledge:
    """模拟每组读取各自进入模型上下文（各是一次工具结果）。"""
    context = _ctx(workspace)
    return FileKnowledge.from_facts([FileFacts(reads=tuple(group)).as_result(context) for group in read_groups])


def _reads_of(observation) -> tuple[FileRead, ...]:
    if observation.facts is None or observation.facts.file_facts is None:
        return ()
    return FileFacts.of_payload(observation.facts.file_facts).reads


# ---------------------------------------------------------------- I1：逐字、连续、只容忍行尾空白


def test_contiguous_block_is_a_partial_read_with_file_line_numbers(tmp_path: Path) -> None:
    lines = _numbered(10)
    target = _write_lines(tmp_path / "a.py", lines)

    (read,) = _find(tmp_path, ["$ sed -n 3,7p a.py", *lines[2:7], "$"], "a.py")

    assert read.path == str(target.resolve())
    assert not read.whole
    assert read.lines == ((3, 7),)
    assert read.total_lines == 10


def test_trailing_whitespace_difference_is_tolerated_but_leading_or_inner_is_not(tmp_path: Path) -> None:
    lines = ["alpha  ", "beta\t", "gamma", "delta"]
    _write_lines(tmp_path / "a.txt", lines)

    (read,) = _find(tmp_path, ["alpha", "beta", "gamma", "delta"], "a.txt")
    assert read.whole

    assert _find(tmp_path, [" alpha", " beta", " gamma", " delta"], "a.txt") == ()
    assert _find(tmp_path, ["alpha", "be ta", "gamma", "delta"], "a.txt") == ()


def test_short_block_of_a_longer_file_does_not_count(tmp_path: Path) -> None:
    lines = _numbered(10)
    _write_lines(tmp_path / "a.py", lines)

    assert _find(tmp_path, lines[4:6], "a.py") == ()


def test_one_differing_shown_line_splits_the_block_and_that_line_is_never_claimed(tmp_path: Path) -> None:
    lines = _numbered(7)
    _write_lines(tmp_path / "a.py", lines)
    shown = [*lines[:3], lines[3] + "X", *lines[4:]]

    (read,) = _find(tmp_path, shown, "a.py")

    assert not read.whole
    assert read.lines == ((1, 3), (5, 7))


def test_tabs_inside_a_line_are_compared_literally(tmp_path: Path) -> None:
    lines = ["def f():", "\treturn 1", "\t# done", "x = f()"]
    _write_lines(tmp_path / "t.py", lines)

    assert _find(tmp_path, ["def f():", "    return 1", "    # done", "x = f()"], "t.py") == ()
    (read,) = _find(tmp_path, lines, "t.py")
    assert read.whole


def test_file_that_is_a_prefix_of_the_shown_text_counts_only_its_own_lines(tmp_path: Path) -> None:
    # 模型确实逐字看到了文件每一行（只是后面还跟着别的文本）：按内容判定算整读。
    lines = _numbered(4)
    _write_lines(tmp_path / "head.py", lines)

    (read,) = _find(tmp_path, [*lines, "extra 1", "extra 2"], "head.py")

    assert read.whole
    assert read.total_lines == 4


def test_unrelated_candidate_is_not_claimed(tmp_path: Path) -> None:
    _write_lines(tmp_path / "a.py", _numbered(5, "a"))
    _write_lines(tmp_path / "b.py", _numbered(5, "b"))

    reads = _find(tmp_path, _numbered(5, "a"), "a.py", "b.py")

    assert [Path(read.path).name for read in reads] == ["a.py"]


# ---------------------------------------------------------------- I2：whole 只在模型看到每一行时


def test_file_longer_than_shown_is_not_whole(tmp_path: Path) -> None:
    lines = _numbered(6)
    _write_lines(tmp_path / "a.py", lines)

    (read,) = _find(tmp_path, lines[:5], "a.py")

    assert not read.whole
    assert read.lines == ((1, 5),)
    assert not _knowledge((read,), workspace=tmp_path).has_read_whole(read.version)


def test_duplicated_block_seen_once_claims_nothing(tmp_path: Path) -> None:
    block = ["if ready:", "    start()", "    log('x')"]
    _write_lines(tmp_path / "dup.py", [*block, *block])

    assert _find(tmp_path, block, "dup.py") == ()


def test_duplicated_block_with_separator_seen_once_claims_nothing(tmp_path: Path) -> None:
    block = ["if ready:", "    start()", "    log('x')"]
    _write_lines(tmp_path / "dup.py", [*block, "middle()", *block])

    assert _find(tmp_path, block, "dup.py") == ()


def test_duplicated_blocks_cannot_be_combined_into_whole_across_outputs(tmp_path: Path) -> None:
    block = ["if ready:", "    start()", "    log('x')"]
    target = _write_lines(tmp_path / "dup.py", [*block, "middle()", *block])

    first = _find(tmp_path, [*block, "middle()"], target)
    second = _find(tmp_path, block, target)
    third = _find(tmp_path, ["middle()", *block[:2]], target)

    assert [read.lines for read in first] == [((1, 4),)]
    assert second == ()
    version = first[0].version
    knowledge = _knowledge(first, second, third, workspace=tmp_path)
    assert not knowledge.has_read_whole(version)


def test_terminal_spans_and_read_file_spans_combine_on_the_same_numbering(tmp_path: Path) -> None:
    lines = _numbered(8)
    target = _write_lines(tmp_path / "a.py", lines, newline="\r\n")
    context = _ctx(tmp_path)
    page = _reads_of(ReadFileTool().execute(str(target), context, offset=1, limit=4))
    terminal = _find(tmp_path, lines[4:], target)

    assert page[0].lines == ((1, 4),)
    assert terminal[0].lines == ((5, 8),)
    assert page[0].total_lines == terminal[0].total_lines == 8
    assert _knowledge(page, terminal, workspace=tmp_path).has_read_whole(page[0].version)

    partial = _find(tmp_path, lines[4:7], target)
    assert not _knowledge(page, partial, workspace=tmp_path).has_read_whole(page[0].version)


def test_same_file_printed_twice_is_not_claimed_twice_or_whole(tmp_path: Path) -> None:
    lines = _numbered(4)
    _write_lines(tmp_path / "a.py", lines)

    reads = _find(tmp_path, [*lines, *lines], "a.py")

    assert all(not read.whole for read in reads)


def test_repeated_boilerplate_does_not_hide_a_real_full_cat(tmp_path: Path) -> None:
    lines = [
        "fn a() {",
        "    one();",
        "}",
        "",
        "fn b() {",
        "    two();",
        "}",
        "",
        "fn c() {",
        "}",
    ]
    _write_lines(tmp_path / "m.rs", lines)

    (read,) = _find(tmp_path, ["$ cat m.rs", *lines, "$ "], "m.rs")
    assert read.whole


def test_boilerplate_lines_alone_never_claim_code_lines(tmp_path: Path) -> None:
    lines = ["fn a() {", "    one();", "}", "", "}", "", "}", "", "fn z() {", "}"]
    _write_lines(tmp_path / "m.rs", lines)

    reads = _find(tmp_path, ["}", "", "}"], "m.rs")

    # 「}、空、}」在文件里出现两处（3-5、5-7）：只看到一份，哪处都不能记。
    assert reads == ()


def test_tiny_file_counts_only_when_a_complete_output_is_exactly_it(tmp_path: Path) -> None:
    # 一两行的巧合在任何输出里都太容易出现：只有某条命令完整、未截断的输出恰好就是整个文件才算。
    (tmp_path / "v.txt").write_text("}\n", encoding="utf-8")

    assert _find(tmp_path, ["fn a() {", "}"], "v.txt", complete=True) == ()
    assert _find(tmp_path, ["}"], "v.txt") == ()  # 输出被截断或不完整
    (read,) = _find(tmp_path, ["}"], "v.txt", complete=True)
    assert read.whole
    assert _find(tmp_path, ["}", "x", "}"], "v.txt", complete=True) == ()


def test_frame_or_blank_artifacts_never_make_a_tiny_file_read(tmp_path: Path) -> None:
    # 曾经的缺陷：整段正文（含结局标记、末尾换行切出的空行）参与比对，只含 ``[exit_code=0]`` 或一个空行的
    # 文件被记成整读。按命令分段后，比对只看命令自己的输出。
    (tmp_path / "marker.txt").write_text("[exit_code=0]\n", encoding="utf-8")
    (tmp_path / "blank.txt").write_text("\n", encoding="utf-8")

    assert _find(tmp_path, ["       1 marker.txt"], "marker.txt", complete=True) == ()
    assert _find(tmp_path, ["       1 blank.txt"], "blank.txt", complete=True) == ()


def test_two_line_file_needs_both_lines_in_order(tmp_path: Path) -> None:
    _write_lines(tmp_path / "v.txt", ["a = 1", "b = 2"])

    assert _find(tmp_path, ["a = 1"], "v.txt", complete=True) == ()
    assert _find(tmp_path, ["b = 2", "a = 1"], "v.txt", complete=True) == ()
    assert _find(tmp_path, ["a = 1", "b = 2"], "v.txt") == ()
    (read,) = _find(tmp_path, ["a = 1", "b = 2"], "v.txt", complete=True)
    assert read.whole


def test_trailing_blank_lines_must_also_be_seen_for_whole(tmp_path: Path) -> None:
    lines = ["x = 1", "y = 2", "z = 3", "", ""]
    _write_lines(tmp_path / "a.py", lines)

    (read,) = _find(tmp_path, lines[:3], "a.py")
    assert not read.whole
    assert read.lines == ((1, 3),)
    (read,) = _find(tmp_path, lines, "a.py")
    assert read.whole


def test_two_candidates_with_overlapping_content(tmp_path: Path) -> None:
    long = _numbered(6)
    _write_lines(tmp_path / "long.py", long)
    _write_lines(tmp_path / "short.py", long[:3])

    reads = {Path(read.path).name: read for read in _find(tmp_path, long, "short.py", "long.py")}

    assert reads["long.py"].whole
    # short.py 的三行都逐字出现过：按内容算整读，总行数是它自己的 3。
    assert reads["short.py"].total_lines == 3

    reads = {Path(read.path).name: read for read in _find(tmp_path, long[:3], "short.py", "long.py")}
    assert not reads["long.py"].whole
    assert reads["long.py"].lines == ((1, 3),)


# ---------------------------------------------------------------- I3：终端显示不忠实的行不算


@pytest.mark.parametrize(
    "bad",
    ["ab\x08c", "\x1b[31mred\x1b[0m", "bell\x07", "vt\x0bline", "ff\x0cline", "del\x7f", "unit\x1fsep"],
)
def test_control_char_lines_never_count_even_if_shown_verbatim(tmp_path: Path, bad: str) -> None:
    lines = ["first = 1", "second = 2", bad, "fourth = 4", "fifth = 5"]
    _write_lines(tmp_path / "c.txt", lines)

    reads = _find(tmp_path, lines, "c.txt")

    for read in reads:
        assert not read.whole
        assert all(not (first <= 3 <= last) for first, last in read.lines)


def test_lone_carriage_return_is_a_line_break_not_an_overwrite(tmp_path: Path) -> None:
    # ``\r`` 被 FileLines 当行终止符，行里不可能含 ``\r``；终端会把 ``a\rb`` 显示成 ``b``：模型看到的
    # 不是 ``a``，所以只给出 ``b`` 时不能把 ``a`` 记成读过。
    (tmp_path / "r.txt").write_bytes(b"progress 10%\rprogress 100%\ndone\nok\n")

    reads = _find(tmp_path, ["progress 100%", "done", "ok"], "r.txt")

    for read in reads:
        assert not read.whole
        assert all(first >= 2 for first, _ in read.lines)


@pytest.mark.parametrize("bad", ["middle = 2\x85", "csi\x9b31m = 2"])
def test_c1_control_char_lines_never_count(tmp_path: Path, bad: str) -> None:
    lines = ["first = 1", bad, "third = 3", "fourth = 4"]
    _write_lines(tmp_path / "c1.txt", lines)
    shown = [line.rstrip() for line in lines]

    reads = _find(tmp_path, shown, "c1.txt")

    for read in reads:
        assert not read.whole
        assert all(not (first <= 2 <= last) for first, last in read.lines)


# ---------------------------------------------------------------- I4：比对读取期间文件变了


def test_file_changed_while_being_read_produces_nothing(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    lines = _numbered(5)
    target = _write_lines(tmp_path / "a.py", lines)
    original = FileLines.iterate.__func__  # type: ignore[attr-defined]

    def iterate_then_change(cls: type[FileLines], file: BinaryIO) -> Iterator[str]:
        with target.open("a", encoding="utf-8") as appended:
            appended.write("appended = True\n")
        yield from original(cls, file)

    monkeypatch.setattr(FileLines, "iterate", classmethod(iterate_then_change))

    assert _find(tmp_path, lines, "a.py") == ()


def test_file_replaced_by_rename_while_being_read_produces_nothing(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    lines = _numbered(5)
    target = _write_lines(tmp_path / "a.py", lines)
    original = FileLines.iterate.__func__  # type: ignore[attr-defined]

    def iterate_then_replace(cls: type[FileLines], file: BinaryIO) -> Iterator[str]:
        replacement = _write_lines(tmp_path / "a.py.new", lines)  # 同内容、同大小，换 inode
        os.replace(replacement, target)
        yield from original(cls, file)

    monkeypatch.setattr(FileLines, "iterate", classmethod(iterate_then_replace))

    assert _find(tmp_path, lines, "a.py") == ()


# ---------------------------------------------------------------- I5：三处证据的行号与总行数一致


_LINE_SHAPES = [
    b"",
    b"\n",
    b"\n\n",
    b"\r",
    b"\r\n",
    b"a\nb\nc",
    b"a\nb\nc\n",
    b"a\r\nb\r\nc\r\n",
    b"a\r\nb\r\nc",
    b"a\rb\rc\r",
    b"a\rb\nc\r\nd",
    b"a\r\r\nb\n",
    b"\xef\xbb\xbfa\nb\nc\n",
    b"\xef\xbb\xbf",
    b"\xef\xbb\xbf\n",
    b"a\n\n\nb\n\n",
    b"u\xe2\x80\xa8v\nw\xc2\xa0\n",  # U+2028 不是行终止符；NBSP 行尾按空白
]


@pytest.mark.parametrize("data", _LINE_SHAPES)
def test_total_lines_agree_across_read_file_search_content_and_terminal(tmp_path: Path, data: bytes) -> None:
    target = tmp_path / "shape.txt"
    target.write_bytes(data)
    expected = FileLines.read(target).lines
    context = _ctx(tmp_path)

    page = _reads_of(ReadFileTool().execute(str(target), context))
    search = _reads_of(
        SearchContentTool().execute(pattern="^", path=str(target), execution_context=context, limit=1000)
    )
    terminal = _find(tmp_path, list(expected), target, complete=True)

    assert [read.total_lines for read in page] == [len(expected)]
    if not expected:
        assert page[0].whole
        assert search == ()
        assert terminal == ()
        return
    assert page[0].lines == ((1, len(expected)),)
    assert {read.total_lines for read in search} == {len(expected)}
    assert sorted(span for read in search for span in read.lines) == [(n, n) for n in range(1, len(expected) + 1)]
    assert terminal and terminal[0].total_lines == len(expected)


def test_line_numbers_agree_after_mixed_terminators_and_bom(tmp_path: Path) -> None:
    target = tmp_path / "mixed.txt"
    target.write_bytes(b"\xef\xbb\xbfh1\rh2\r\nh3\nL4 = 4\nL5 = 5\nL6 = 6\nL7 = 7")
    context = _ctx(tmp_path)

    page = _reads_of(ReadFileTool().execute(str(target), context, offset=4, limit=3))
    search = _reads_of(SearchContentTool().execute(pattern="L5", path=str(target), execution_context=context))
    terminal = _find(tmp_path, ["L4 = 4", "L5 = 5", "L6 = 6"], target)

    assert page[0].lines == ((4, 6),)
    assert search[0].lines == ((5, 5),)
    assert terminal[0].lines == ((4, 6),)
    assert page[0].total_lines == search[0].total_lines == terminal[0].total_lines == 7


def _iterate(text: str) -> tuple[str, ...]:
    return tuple(FileLines.iterate(io.BytesIO(text.encode("utf-8"))))


def test_file_lines_rules() -> None:
    assert _iterate("") == ()
    assert _iterate("\n") == ("",)
    assert _iterate("a\r\n\rb") == ("a", "", "b")
    assert _iterate("\ufeffa\n\ufeffb") == ("a", "\ufeffb")
    assert _iterate("a\u2028b\x85c\x0bd\x0ce") == ("a\u2028b\x85c\x0bd\x0ce",)


def test_file_lines_leave_the_stream_open_for_the_caller() -> None:
    stream = io.BytesIO(b"a\nb\n")
    assert tuple(FileLines.iterate(stream)) == ("a", "b")
    assert not stream.closed


# ---------------------------------------------------------------- I6：候选路径只是过滤器


def test_command_words_pick_paths_and_skip_options_and_expansions() -> None:
    words = CommandPathWords.of(
        "cat -n src/a.py 'my file.txt' --file=conf.ini HEAD:lib/b.py $HOME/x *.py {a,b}.txt | head -5 > out.log"
    )

    assert "src/a.py" in words
    assert "my file.txt" in words
    assert "conf.ini" in words
    assert "lib/b.py" in words
    assert "-n" not in words
    assert not any("$" in word or "*" in word or "{" in word for word in words)
    assert "|" not in words and ">" not in words


@pytest.mark.parametrize("command", ['cat "unterminated', "", "   ", "|||", "cat a\x00b", "echo `id`"])
def test_command_words_never_raise(command: str) -> None:
    CommandPathWords.of(command)


def test_windows_words_keep_backslashes_and_drive_colon(use_platform: Callable[[str], HostPlatform]) -> None:
    use_platform("win32")

    words = CommandPathWords.of(r'type C:\Users\me\a.txt "D:\x y\b.txt" .\rel\c.txt')

    assert r"C:\Users\me\a.txt" in words
    assert r"D:\x y\b.txt" in words
    assert r".\rel\c.txt" in words


def test_relative_words_resolve_against_cwd_not_workspace_root(tmp_path: Path) -> None:
    lines = _numbered(4)
    sub = tmp_path / "sub"
    sub.mkdir()
    _write_lines(sub / "a.py", lines)
    _write_lines(tmp_path / "a.py", _numbered(4, "other"))

    (read,) = _find(tmp_path, lines, *CommandPathWords.of("cat a.py"), cwd=sub)

    assert read.path == str((sub / "a.py").resolve())


def test_symlink_is_recorded_on_its_target(tmp_path: Path) -> None:
    lines = _numbered(4)
    target = _write_lines(tmp_path / "real.py", lines)
    (tmp_path / "link.py").symlink_to(target)

    (read,) = _find(tmp_path, lines, "link.py")

    assert read.path == str(target.resolve())


def test_home_tilde_word_is_expanded(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    home = tmp_path / "home"
    home.mkdir()
    lines = _numbered(4)
    _write_lines(home / "notes.txt", lines)
    monkeypatch.setenv("HOME", str(home))

    (read,) = _find(tmp_path, lines, "~/notes.txt")

    assert read.path == str((home / "notes.txt").resolve())


@pytest.fixture
def protected_home(tmp_path: Path) -> Iterator[Path]:
    root = tmp_path / "data"
    (root / ".cosir" / "config").mkdir(parents=True)
    paths.override(DATA_DIR=root)
    try:
        yield root
    finally:
        paths.reset()


def test_protected_paths_are_rejected_directly_and_through_symlinks(tmp_path: Path, protected_home: Path) -> None:
    lines = ["OPENAI_API_KEY=sk-secret-1", "OTHER=2", "THIRD=3"]
    secret = _write_lines(protected_home / ".cosir" / ".env", lines)
    workspace = tmp_path / "ws"
    workspace.mkdir()
    (workspace / "env.link").symlink_to(secret)

    segment = OutputSegment(lines=tuple(lines), complete=True, words=(str(secret), "env.link"), cwd=workspace)
    assert ReadsInOutput.find([segment], workspace_root=workspace) == ()


@pytest.mark.parametrize("word", ["/dev/stdin", "/dev/zero", "/dev/null", "/dev/fd/0", ".", "..", "missing.txt", "sub"])
def test_devices_directories_and_missing_paths_give_nothing(tmp_path: Path, word: str) -> None:
    (tmp_path / "sub").mkdir()

    assert _find(tmp_path, ["", "x", "y", "z"], word) == ()


# ---------------------------------------------------------------- I7：永不抛异常，失败即无证据


def test_binary_non_utf8_oversized_and_empty_inputs_give_nothing(tmp_path: Path) -> None:
    (tmp_path / "bin").write_bytes(b"a\nb\x00\nc\n")
    (tmp_path / "latin").write_bytes(b"caf\xe9\nb\nc\n")
    big_line = "y" * 99
    (tmp_path / "big").write_text((big_line + "\n") * (ReadsInOutput.max_bytes // 100 + 1), encoding="utf-8")
    (tmp_path / "empty").write_bytes(b"")

    assert _find(tmp_path, ["a", "b\x00", "c"], "bin") == ()
    assert _find(tmp_path, ["caf\ufffd", "b", "c"], "latin") == ()
    assert _find(tmp_path, [big_line] * 5, "big") == ()
    assert _find(tmp_path, ["", ""], "empty") == ()
    assert _find(tmp_path, [], "bin") == ()


def test_very_long_line_matches_only_in_full(tmp_path: Path) -> None:
    long_line = "x" * 300_000
    _write_lines(tmp_path / "min.js", [long_line])

    assert _find(tmp_path, [long_line[:2000]], "min.js") == ()
    (read,) = _find(tmp_path, [long_line], "min.js", complete=True)
    assert read.whole


def test_nul_in_word_gives_nothing(tmp_path: Path) -> None:
    assert _find(tmp_path, ["a"], "a\x00b") == ()


@requires_posix_permissions()
def test_unreadable_file_gives_nothing(tmp_path: Path) -> None:
    target = _write_lines(tmp_path / "a.py", _numbered(4))
    target.chmod(0)
    try:
        assert _find(tmp_path, _numbered(4), "a.py") == ()
    finally:
        target.chmod(0o600)


def test_unknown_user_tilde_word_does_not_raise(tmp_path: Path) -> None:
    assert _find(tmp_path, ["x"], "~no_such_user_cosir_zz/a.txt") == ()


def test_overlong_path_word_does_not_raise(tmp_path: Path) -> None:
    assert _find(tmp_path, ["x"], "a" * 300 + "/b.txt") == ()


@requires_posix_permissions()
def test_word_under_unsearchable_directory_does_not_raise(tmp_path: Path) -> None:
    locked = tmp_path / "locked"
    locked.mkdir()
    _write_lines(locked / "a.py", _numbered(4))
    locked.chmod(0)
    try:
        assert _find(tmp_path, _numbered(4), "locked/a.py") == ()
    finally:
        locked.chmod(0o700)


def test_heavy_repetition_gives_up_quickly(tmp_path: Path) -> None:
    """满是重复行的文件对上满是重复行的输出：比对工作量超限即放弃（宁漏），不能拖住工具结果。"""
    import time

    (tmp_path / "blank.txt").write_text("\n" * 200_000, encoding="utf-8")
    started = time.monotonic()
    assert _find(tmp_path, [""] * 2_000, "blank.txt") == ()
    assert time.monotonic() - started < 1.0


def test_repetitive_log_blocks_resolve_in_linear_time(tmp_path: Path) -> None:
    """曾经的缺陷：去歧义两两比较，重复的调用栈日志让一个候选比对十几秒。占用表的开销不超过比对量上限。"""
    import time

    blocks: list[str] = []
    shown: list[str] = []
    for index in range(560):
        blocks += ["  at a()", "  at b()", "  at c()", f"ts {index}"]
        shown += ["  at a()", "  at b()", "  at c()", f"other {index}"]
    _write_lines(tmp_path / "log.txt", blocks)

    started = time.monotonic()
    assert _find(tmp_path, shown, "log.txt") == ()
    assert time.monotonic() - started < 2.0


def test_comparison_budget_is_shared_by_the_whole_call(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    """预算按一次调用计：多个候选、多段输出共用一份，用完的候选放弃（宁漏），先到的照常认出。"""
    lines = _numbered(6)
    for name in ("a.py", "b.py", "c.py"):
        _write_lines(tmp_path / name, lines)
    monkeypatch.setattr(ReadsInOutput, "max_comparisons", 13)

    reads = _find(tmp_path, lines, "a.py", "b.py", "c.py")

    assert [Path(read.path).name for read in reads] == ["a.py", "b.py"]


def test_blocks_are_found_inside_one_command_output_only(tmp_path: Path) -> None:
    """连续段不跨命令输出：两段各给文件的一半，拼起来不构成一段连续的读取。"""
    lines = _numbered(6)
    _write_lines(tmp_path / "a.py", lines)
    first = OutputSegment(lines=tuple(lines[:2]), complete=True, words=("a.py",), cwd=tmp_path)
    second = OutputSegment(lines=tuple(lines[2:4]), complete=True, words=("a.py",), cwd=tmp_path)

    assert ReadsInOutput.find([first, second], workspace_root=tmp_path) == ()
