"""read_file 的分页契约：页头报总行数、页尾给续读 offset 或文件尾、整页不超模型通道上限。

模型据这些事实决定是否继续读，不必再用 shell 数行数（设计文档 A2）。展示数据沿用
``tool_ui_display_contract.md``：读到尾记 ``END``，没读完时行范围就是说明，不另带截断标记。
"""

from __future__ import annotations

from pathlib import Path
from types import SimpleNamespace

from app.common.config.constant import Constant
from app.tools.tool_handler.file.read_file import ReadFileTool
from app.tools.tool_handler.file.reader.read_file_text import TextPageReader


def _ctx(root: Path) -> SimpleNamespace:
    return SimpleNamespace(
        workspace_root=root, session_id=1, output_budget_chars=Constant.Tools.MAX_OUTPUT_CHARS
    )


def _write_lines(root: Path, name: str, count: int, width: int = 6) -> Path:
    path = root / name
    path.write_text("\n".join(f"L{i}".ljust(width, "x") for i in range(1, count + 1)), "utf-8")
    return path


def test_page_header_reports_total_lines_and_footer_gives_next_offset(tmp_path: Path) -> None:
    _write_lines(tmp_path, "a.txt", 1000)

    observation = ReadFileTool().execute(path="a.txt", execution_context=_ctx(tmp_path), limit=3)

    assert observation.status == "success"
    lines = observation.content.splitlines()
    assert lines[0] == "[lines 1-3 of 1000]"
    assert lines[1:4] == ["1| L1xxxx", "2| L2xxxx", "3| L3xxxx"]
    assert lines[-1] == "[continue with offset=4]"
    assert observation.display_data["line_range"] == {"start": 1, "end": 3}
    assert "truncated" not in observation.display_data


def test_reading_to_the_end_marks_end_of_file(tmp_path: Path) -> None:
    _write_lines(tmp_path, "a.txt", 10)

    observation = ReadFileTool().execute(
        path="a.txt", execution_context=_ctx(tmp_path), offset=8, limit=50
    )

    lines = observation.content.splitlines()
    assert lines[0] == "[lines 8-10 of 10]"
    assert lines[-1] == "[end of file]"
    assert observation.display_data["line_range"] == {"start": 8, "end": "END"}


def test_character_budget_pages_inside_the_tool_below_the_output_limit(tmp_path: Path) -> None:
    """长行文件在字符预算处整行停下：结果不会再被 ToolOutputBudget 中段截断；展示数据只给行范围。"""

    _write_lines(tmp_path, "big.txt", 1000, width=100)

    observation = ReadFileTool().execute(
        path="big.txt", execution_context=_ctx(tmp_path), limit=2000
    )

    assert len(observation.content) <= Constant.Tools.MAX_OUTPUT_CHARS
    lines = observation.content.splitlines()
    assert lines[0].startswith("[lines 1-") and lines[0].endswith(" of 1000]")
    assert lines[-1].startswith("[stopped at the character budget; continue with offset=")
    next_offset = int(lines[-1].rsplit("=", 1)[1].rstrip("]"))
    assert lines[-2].startswith(f"{next_offset - 1}| ")
    assert "truncated" not in observation.display_data
    assert "status_hint" not in observation.display_data


def test_empty_file_and_offset_past_end_state_the_fact(tmp_path: Path) -> None:
    (tmp_path / "empty.txt").write_text("", encoding="utf-8")
    _write_lines(tmp_path, "a.txt", 5)
    tool = ReadFileTool()

    empty = tool.execute(path="empty.txt", execution_context=_ctx(tmp_path))
    past = tool.execute(path="a.txt", execution_context=_ctx(tmp_path), offset=9)

    assert empty.content == "[empty file]\n[end of file]"
    assert empty.display_data["line_range"] == {"start": 1, "end": "END"}
    assert past.content == "[offset 9 is past the end: the file has 5 lines]\n[end of file]"
    assert past.display_data["line_range"] == {"start": 9, "end": "END"}


def test_description_states_the_real_budget_and_paging_facts() -> None:
    description = ReadFileTool().description

    assert f"about {TextPageReader.content_chars(Constant.Tools.MAX_OUTPUT_CHARS) // 1000}K characters" in description
    assert "100K" not in description
    assert "`lines a-b of N`" in description
    assert "`[end of file]`" in description
    assert TextPageReader.content_chars(Constant.Tools.MAX_OUTPUT_CHARS) < Constant.Tools.MAX_OUTPUT_CHARS


# 目的：超长行只显示开头也算读到，否则这类文件（压缩过的 JS、单行 JSON）永远凑不齐全文、write_file 覆盖不了；
# 潜在缺陷：截断的行被排除在已读之外、模型看不出这一行没显示完、只读了一页也被当成读过全文。
def test_lines_shown_only_in_part_still_count_toward_the_whole_file(tmp_path: Path) -> None:
    from app.tools.file_system.facts.file_version import FileVersion
    from app.tools.file_system.knowledge import FileKnowledge

    long_line = "x" * (TextPageReader.max_line_chars + 500)
    path = tmp_path / "min.js"
    path.write_text(f"a\n{long_line}\nb\n", "utf-8")
    version = FileVersion.of(path)

    observation = ReadFileTool().execute("min.js", _ctx(tmp_path))

    assert observation.facts is not None
    assert version is not None and FileKnowledge.from_facts([observation.facts]).has_read_whole(version)
    shown = f"first {TextPageReader.max_line_chars} of {len(long_line)} chars shown"
    assert f"[line truncated: {shown}]" in (observation.content or "")

    first_page = ReadFileTool().execute("min.js", _ctx(tmp_path), limit=2)
    assert first_page.facts is not None
    assert not FileKnowledge.from_facts([first_page.facts]).has_read_whole(version)
