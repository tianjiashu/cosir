"""edit_file 只认原文：不容忍空白、缩进与 Unicode 差异，失败时给出最近的几行或点明缩进差在哪。"""

from __future__ import annotations

from pathlib import Path

import pytest

from app.core.tool.schemas import ToolExecutionContext
from app.tools.tool_handler.file.edit_file import EditFileTool
from app.tools.tool_handler.file.file_edit.text_match import TextMatchError, replace_exact
from app.tools.tool_handler.file.read_file import ReadFileTool
from tests.file_knowledge_support import with_workspace_reads


def _ctx(root: Path) -> ToolExecutionContext:
    return ToolExecutionContext(
        session_id=1, workspace_id=1, workspace_root=root, step_id="s", run_id=1, turn=1, tool_call_id="c"
    )


def _edit(root: Path, **kwargs):
    return EditFileTool().execute(execution_context=with_workspace_reads(_ctx(root)), **kwargs)


def test_replace_exact_requires_a_unique_verbatim_match() -> None:
    assert replace_exact("a = 1\nb = 2\n", "b = 2", "b = 3") == ("a = 1\nb = 3\n", 1)
    assert replace_exact("x\nx\n", "x", "y", replace_all=True) == ("y\ny\n", 2)
    with pytest.raises(TextMatchError, match="matches 2 places"):
        replace_exact("x\nx\n", "x", "y")
    with pytest.raises(TextMatchError, match="most similar sections"):
        replace_exact("    value = compute()\n", "value = compute(  )", "v")


@pytest.mark.parametrize(
    "drifted",
    [
        "\treturn 1",  # 缩进不同（制表符）
        "return  1",  # 空白不同
        "return “1”",  # 智能引号
    ],
)
def test_edit_file_refuses_near_matches_and_leaves_the_file_alone(tmp_path: Path, drifted: str) -> None:
    target = tmp_path / "m.py"
    target.write_text('def f():\n    return 1\n    return "1"\n', encoding="utf-8")

    observation = _edit(tmp_path, path="m.py", old_string=drifted, new_string="    return 2")

    assert observation.status == "error"
    assert "no exact match" in (observation.content or "")
    assert target.read_text(encoding="utf-8") == 'def f():\n    return 1\n    return "1"\n'


def test_edit_file_replaces_and_keeps_the_files_line_endings(tmp_path: Path) -> None:
    target = tmp_path / "m.txt"
    target.write_bytes(b"one\r\ntwo\r\nthree\r\n")

    observation = _edit(tmp_path, path="m.txt", old_string="one\ntwo", new_string="one\nTWO")

    assert observation.status == "success", observation.content
    assert target.read_bytes() == b"one\r\nTWO\r\nthree\r\n"
    assert observation.display_data["kind"] == "file-changes"


def test_edit_file_needs_a_unique_match_or_replace_all(tmp_path: Path) -> None:
    target = tmp_path / "m.txt"
    target.write_text("x\nx\n", encoding="utf-8")

    ambiguous = _edit(tmp_path, path="m.txt", old_string="x", new_string="y")
    everywhere = _edit(tmp_path, path="m.txt", old_string="x", new_string="y", replace_all=True)

    assert ambiguous.status == "error" and "matches 2 places" in (ambiguous.content or "")
    assert everywhere.status == "success" and target.read_text(encoding="utf-8") == "y\ny\n"


def test_text_after_the_arrow_of_read_file_output_is_the_line_verbatim(tmp_path: Path) -> None:
    """照抄 read_file 每行 → 之后的文字就能命中：格式里没有会被当成缩进的分隔空白。"""
    (tmp_path / "m.json").write_text('{\n  "a": {\n    "zh": "x"\n  }\n}\n', encoding="utf-8")
    listing = ReadFileTool().execute("m.json", _ctx(tmp_path)).content or ""
    copied = "\n".join(line.split("→", 1)[1] for line in listing.splitlines()[2:4])

    observation = _edit(tmp_path, path="m.json", old_string=copied, new_string='  "a": {\n    "zh": "y"')

    assert observation.status == "success", observation.content


def test_indentation_only_mismatch_names_the_line_and_both_indents() -> None:
    """seq 232 的形状：每行多一个空格。报错点明哪一行、文件里几个、你写了几个，并给出可照抄的原文。"""
    content = '      },\n      "when": {\n       "zh": "a",\n       "en": "b"\n'
    with pytest.raises(TextMatchError) as raised:
        replace_exact(content, '        "zh": "a",\n        "en": "b"', "x")

    message = str(raised.value)
    assert "lines 3-4 match once leading whitespace is ignored" in message
    assert "line 3 starts with 7 spaces in the file, your text has 8 spaces" in message
    assert '3→       "zh": "a",' in message
    assert "most similar sections" not in message




def test_an_edit_that_breaks_python_is_written_with_an_english_syntax_warning(tmp_path: Path) -> None:
    """语法检查是软提醒：照常写入、报成功，并在 content 里用英文指出位置，模型据此接着改。"""
    (tmp_path / "mod.py").write_text("def f():\n    return 1\n", encoding="utf-8")

    observation = _edit(tmp_path, path="mod.py", old_string="def f():", new_string="def f(:")

    assert observation.status == "success"
    assert (tmp_path / "mod.py").read_text(encoding="utf-8") == "def f(:\n    return 1\n"
    content = observation.content or ""
    assert content.startswith("success\nsyntax warning:\n")
    assert "syntax error" in content and "edit_file" in content
    assert content.isascii()


def test_a_failed_match_ends_with_the_copyable_section_and_nothing_glued_to_it(tmp_path: Path) -> None:
    """seq 232：统一追加的「重读再试」曾粘在候选片段最后一行上，模型照抄会带走。片段必须是消息的最后一段。"""
    (tmp_path / "m.py").write_text("def handle(request):\n    return respond(request)\n", encoding="utf-8")

    observation = _edit(tmp_path, path="m.py", old_string="    return respond(req)", new_string="    return 1")

    content = observation.content or ""
    assert observation.status == "error"
    assert content.splitlines()[-1] == "2→    return respond(request)"
    assert "Read the current file" not in content


def test_multiple_matches_name_their_lines_and_the_replace_all_parameter() -> None:
    with pytest.raises(TextMatchError) as raised:
        replace_exact("x = 1\ny = 2\nx = 1\n", "x = 1", "x = 3")

    message = str(raised.value)
    assert "matches 2 places in the file (lines 1, 3)" in message
    assert "set replace_all to true" in message


def test_line_number_prefixes_in_new_string_are_refused_even_in_a_large_file(tmp_path: Path) -> None:
    """检查的是模型写的 new_string：大文件里换几行，整份文件的污染占比永远到不了阈值。"""
    body = "".join(f"line {n}\n" for n in range(500))
    (tmp_path / "big.txt").write_text(body, encoding="utf-8")

    observation = _edit(tmp_path, path="big.txt", old_string="line 10\n", new_string="11→line 10\n12→extra\n")

    assert observation.status == "error"
    assert "N→" in (observation.content or "")
    assert (tmp_path / "big.txt").read_text(encoding="utf-8") == body

