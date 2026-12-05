"""写法守卫：事件循环上的等待不得靠循环里现读停止信号来发现停止，要放进 ``DriveStopScope``。

为什么：现读只能在等待自己返回时看到信号。模型沉默思考时几十秒不出帧，用户点了停止也要等到下一帧
（曾经最长 24 秒）。``DriveStopScope`` 在打信号时当场打断等待。

判定：协程函数里的循环（``for`` / ``async for`` / ``while``）中调用 ``is_cancelled()``。循环外的单点检查
（如 ``prepare_input`` 进入本步时查一次）不是等待，不在此列；工作线程里的同步轮询（工具 handler）
没有作用域可用，也不在此列。
"""

from __future__ import annotations

import ast
from pathlib import Path

_APP_DIR = Path(__file__).resolve().parents[1] / "app"
_LOOPS = (ast.For, ast.AsyncFor, ast.While)


def _own_nodes(node: ast.AST):
    """遍历 ``node`` 的子孙，不进入嵌套的函数与类（它们另算）。"""
    for child in ast.iter_child_nodes(node):
        if isinstance(child, ast.FunctionDef | ast.AsyncFunctionDef | ast.Lambda | ast.ClassDef):
            continue
        yield child
        yield from _own_nodes(child)


def _polls_in_loop(function: ast.AsyncFunctionDef) -> list[int]:
    lines = []
    for loop in (node for node in _own_nodes(function) if isinstance(node, _LOOPS)):
        for node in _own_nodes(loop):
            if (
                isinstance(node, ast.Call)
                and isinstance(node.func, ast.Attribute)
                and node.func.attr == "is_cancelled"
            ):
                lines.append(node.lineno)
    return lines


def test_coroutines_do_not_poll_the_stop_signal_in_loops() -> None:
    violations = []
    for path in sorted(_APP_DIR.rglob("*.py")):
        tree = ast.parse(path.read_text(encoding="utf-8"), filename=str(path))
        for function in (node for node in ast.walk(tree) if isinstance(node, ast.AsyncFunctionDef)):
            for line in _polls_in_loop(function):
                violations.append(f"{path.relative_to(_APP_DIR.parent)}:{line}")
    assert not violations, (
        "协程里的循环在现读停止信号，等待期间停止会被拖住；把等待放进 rc.stop_scope(...)：\n"
        + "\n".join(violations)
    )
