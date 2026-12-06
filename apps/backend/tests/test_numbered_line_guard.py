"""守卫：文件工具给模型看的带行号原文只经 ``numbered_line`` 渲染；连同它的行号污染检测。

曾经三处（``read_file``、编辑失败的候选片段、``search_content``）各自手写行号格式，分隔用的空格紧贴缩进，
模型复制原文时多抄一个空格导致编辑失败；改一处不会带动另外两处。这里扫描 f-string 里「插值后紧跟
行号分隔符」的写法（``f"{n}| {line}"``、``f"{n}→{line}"``），要求格式只在唯一落点里出现。
"""

import ast
from pathlib import Path

from app.tools.tool_handler.file import numbered_line

_FILE_TOOLS = Path(__file__).resolve().parents[1] / "app" / "tools" / "tool_handler" / "file"
_HOME = Path(numbered_line.__file__).resolve()
_DELIMITERS = ("|", numbered_line.DELIMITER)


def _hand_written_prefixes(source: str) -> list[int]:
    lines: list[int] = []
    for node in ast.walk(ast.parse(source)):
        if not isinstance(node, ast.JoinedStr):
            continue
        for left, right in zip(node.values, node.values[1:], strict=False):
            if (
                isinstance(left, ast.FormattedValue)
                and isinstance(right, ast.Constant)
                and isinstance(right.value, str)
                and right.value.startswith(_DELIMITERS)
            ):
                lines.append(node.lineno)
    return lines


def test_file_tools_render_numbered_lines_only_through_numbered_line() -> None:
    offenders = [
        f"{path.relative_to(_FILE_TOOLS)}:{line}"
        for path in sorted(_FILE_TOOLS.rglob("*.py"))
        if path.resolve() != _HOME
        for line in _hand_written_prefixes(path.read_text(encoding="utf-8"))
    ]
    assert offenders == [], f"手写了行号前缀，改用 numbered_line：{offenders}"


def test_guard_recognizes_hand_written_prefixes() -> None:
    assert _hand_written_prefixes('f"{n}| {line}"') == [1]
    assert _hand_written_prefixes('f"{n:4d}→{line}"') == [1]
    assert _hand_written_prefixes('f"{path}: {error}"') == []


def test_line_number_pollution_is_detected_in_exactly_the_rendered_shape() -> None:
    """写入工具据此拒绝把带行号的输出整体回写；低于阈值不误报，普通代码里偶尔出现 ``1→`` 照常写入。"""
    numbered = "\n".join(
        numbered_line.render_line(n, text) for n, text in enumerate(["import os", "print(1)", ""], 1)
    )

    assert numbered_line.looks_line_numbered(numbered) is True
    assert numbered_line.looks_line_numbered("import os\nprint(1)\n") is False
    assert numbered_line.looks_line_numbered("") is False
    assert numbered_line.looks_line_numbered("1→a\nplain\nplain\nplain\nplain\n") is False
