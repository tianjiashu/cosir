"""守卫：外部给的模式串只经 ``LinearRegex``（RE2）编译，Python ``re`` 只编译本仓写死的模式。

``re`` 会回溯，一次匹配期间不让出 GIL（理由见 ``app/common/linear_regex.py``）。这里按 AST 检查 ``app/`` 里
每次调用 ``re`` 编译或匹配函数的第一个参数：只放行字符串字面量、由字面量拼成的串、模块级常量名与
``re.escape(...)``。pathspec 自己用 ``re`` 匹配，所以也不许直接用它的 ``PathSpec`` 匹配。
语法上看不出安全、实际安全的调用登记在 ``_ALLOWED``，写明理由。
"""

from __future__ import annotations

import ast
from pathlib import Path

APP = Path(__file__).resolve().parents[1] / "app"
_RE_FUNCTIONS = {
    "compile",
    "search",
    "match",
    "fullmatch",
    "findall",
    "finditer",
    "sub",
    "subn",
    "split",
}
# (文件, 所在函数) → 理由
_ALLOWED = {
    ("app/common/config/constant.py", "<module>"): (
        "附件文件名正则的扩展名分支由常量 IMAGE_FORMATS 拼成，不是外部输入"
    ),
    ("app/core/workflow/message_queue/message_bodies/rendering.py", "escape_tags"): (
        "标签名来自本仓常量，逐个 re.escape 后拼成分支"
    ),
}


def _is_constant_pattern(node: ast.expr) -> bool:
    if isinstance(node, ast.Constant) and isinstance(node.value, str | bytes):
        return True
    if isinstance(node, ast.JoinedStr):
        return all(isinstance(part, ast.Constant) for part in node.values)
    if isinstance(node, ast.BinOp) and isinstance(node.op, ast.Add):
        return _is_constant_pattern(node.left) and _is_constant_pattern(node.right)
    # 模块级常量（全大写名）是本仓写死的模式。
    if isinstance(node, ast.Name) and node.id.isupper():
        return True
    return (
        isinstance(node, ast.Call)
        and isinstance(node.func, ast.Attribute)
        and node.func.attr == "escape"
        and isinstance(node.func.value, ast.Name)
        and node.func.value.id == "re"
    )


def _offence(call: ast.Call) -> str | None:
    if not isinstance(call.func, ast.Attribute):
        return None
    target, name = call.func.value, call.func.attr
    if (
        isinstance(target, ast.Name)
        and target.id == "re"
        and name in _RE_FUNCTIONS
        and call.args
        and not _is_constant_pattern(call.args[0])
    ):
        return f"re.{name}({ast.unparse(call.args[0])})"
    if (
        isinstance(target, ast.Attribute)
        and target.attr == "PathSpec"
        and isinstance(target.value, ast.Name)
        and target.value.id == "pathspec"
    ):
        return f"pathspec.PathSpec.{name}"
    return None


class _Scanner(ast.NodeVisitor):
    """按所在函数（最内层）归属每个调用，例外按函数登记。"""

    def __init__(self, file: str) -> None:
        self.file = file
        self.function = "<module>"
        self.found: list[str] = []

    def visit_FunctionDef(self, node: ast.FunctionDef | ast.AsyncFunctionDef) -> None:
        outer, self.function = self.function, node.name
        self.generic_visit(node)
        self.function = outer

    visit_AsyncFunctionDef = visit_FunctionDef

    def visit_Call(self, node: ast.Call) -> None:
        offence = _offence(node)
        if offence is not None and (self.file, self.function) not in _ALLOWED:
            self.found.append(f"{self.file}:{node.lineno} ({self.function}) {offence}")
        self.generic_visit(node)


def test_untrusted_patterns_never_reach_python_re() -> None:
    found = []
    for path in sorted(APP.rglob("*.py")):
        scanner = _Scanner(str(path.relative_to(APP.parent)))
        scanner.visit(ast.parse(path.read_text(encoding="utf-8"), filename=str(path)))
        found.extend(scanner.found)

    assert found == []
