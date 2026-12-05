"""写法守卫：工具失败在调用行上只是一个标志，后端不再为它造界面说明（AGENTS「错误三通道隔离」）。

曾经每个失败调用点都要传一句约 5 字的 ``status_hint``，6 个分类类各维护一张提示表，只为调用行上一句红字；
界面改成只画标志后，这条链路整条删除。守的是「失败说明进界面」这一类写法：``app/`` 里不得再出现
``status_hint`` 这个名字（参数、属性、方法、字典键），取消原因另有 ``cancel_reason``。失败原因只交给模型。
"""

from __future__ import annotations

import ast
from pathlib import Path

_APP = Path(__file__).resolve().parents[1] / "app"
_FORBIDDEN = "status_hint"


def violations(source: str) -> list[int]:
    """源码里出现失败提示名字的行号：关键字参数、形参、属性、函数名或字符串键。"""

    lines: list[int] = []
    for node in ast.walk(ast.parse(source)):
        named = (
            (isinstance(node, ast.keyword) and node.arg == _FORBIDDEN)
            or (isinstance(node, ast.arg) and node.arg == _FORBIDDEN)
            or (isinstance(node, ast.Attribute) and node.attr == _FORBIDDEN)
            or (isinstance(node, ast.Name) and node.id == _FORBIDDEN)
            or (isinstance(node, ast.FunctionDef) and node.name == _FORBIDDEN)
            or (isinstance(node, ast.Constant) and node.value == _FORBIDDEN)
        )
        if named:
            lines.append(getattr(node, "lineno", 0))
    return lines


def test_app_has_no_failure_text_for_the_ui() -> None:
    found = [
        f"{path.relative_to(_APP.parent)}:{line}"
        for path in sorted(_APP.rglob("*.py"))
        for line in violations(path.read_text(encoding="utf-8"))
    ]
    assert found == [], "失败只画标志，原因只给模型；取消原因用 cancel_reason：\n" + "\n".join(found)


def test_counterexamples_are_caught() -> None:
    assert violations('tool_error("read_file", "x.", status_hint="读取失败")')
    assert violations("def f(status_hint: str) -> None: ...")
    assert violations("failure.status_hint()")
    assert violations('data = {"status_hint": "x"}')
    assert violations("class E:\n    def status_hint(self): ...")
    assert not violations('tool_error("read_file", "x.")')
