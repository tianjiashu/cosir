"""守卫：文件工具切行、读原文只经 ``FileLines``，不另起一套。

曾经 ``edit_file`` 用 ``read_text`` 读入（终止符丢了，写回只能猜，改一行把全文行尾都改了）、编辑失败的候选
片段与 diff 用 ``splitlines``（``\\f``、``\\u2028`` 也断行，行号和 ``read_file`` 对不上）。这两种写法一出现，
就有了第二套「第几行」或第二份原文。扫描文件工具目录里对 ``read_text`` / ``splitlines`` 的调用。

「是不是文本」同理只问 ``FileLines``（``NotTextFile``）：读、搜、认终端输出曾经各用 NUL 字节判断一遍，UTF-16 文件被
当成二进制，和界面的判断也不一致。
"""

import ast
from pathlib import Path

_APP = Path(__file__).resolve().parents[1] / "app"
_SCANNED = (_APP / "tools" / "file_system", _APP / "tools" / "tool_handler" / "file")
_FORBIDDEN = frozenset({"read_text", "splitlines"})

# 例外：解析忽略规则文件，规则行不给模型看行号，也不写回。
_EXCEPTIONS = {
    Path("tools/tool_handler/file/search/gitignore_rules.py"): "解析 .gitignore 规则",
    Path("tools/tool_handler/file/search/ignore_rules.py"): "解析 .fileignore 规则并计数上限",
}


def _calls(source: str) -> list[tuple[int, str]]:
    return [
        (node.lineno, node.func.attr)
        for node in ast.walk(ast.parse(source))
        if isinstance(node, ast.Call)
        and isinstance(node.func, ast.Attribute)
        and node.func.attr in _FORBIDDEN
    ]


def test_file_tools_split_and_read_text_only_through_file_lines() -> None:
    offenders = [
        f"{path.relative_to(_APP)}:{line} {name}"
        for root in _SCANNED
        for path in sorted(root.rglob("*.py"))
        if path.relative_to(_APP) not in _EXCEPTIONS
        for line, name in _calls(path.read_text(encoding="utf-8"))
    ]

    assert offenders == [], "文件工具的切行与原文只经 FileLines（app/tools/file_system/file_lines.py）"


def test_exceptions_are_still_needed() -> None:
    for relative in _EXCEPTIONS:
        assert _calls((_APP / relative).read_text(encoding="utf-8")), f"{relative} 已不需要例外"


def test_file_tools_do_not_detect_binary_files_themselves() -> None:
    offenders = [
        f"{path.relative_to(_APP)}:{node.lineno}"
        for root in _SCANNED
        for path in sorted(root.rglob("*.py"))
        for node in ast.walk(ast.parse(path.read_text(encoding="utf-8")))
        if isinstance(node, ast.Constant) and node.value == b"\x00"
    ]

    assert offenders == [], "是不是文本由 FileLines 判断（NotTextFile），不自己找 NUL 字节"
