"""写法守卫：不得用 ``getattr(obj, "方法名", None)`` 探测可选钩子再静默跳过（AGENTS「禁止的写法」）。

这种写法在契约方法不存在时什么都不做、也不留日志，调用点、被调用方和测试都看不出来。契约方法
要直接调用，缺了就让 ``AttributeError`` 暴露；可选能力在装配期显式声明。

判定：``getattr`` 带默认值、属性名是字面量，且取到的值被当成可调用的来用——直接调用、交给
``callable()``，或先赋给局部名、同一函数里再调用或交给 ``callable()``。只读数据属性（``errno``、
``body`` 等）不会被调用，不在此列。第一个参数是本文件导入的模块时（按平台探测 ``os.killpg``
这类标准库能力）放行。
"""

from __future__ import annotations

import ast
from pathlib import Path

_APP_DIR = Path(__file__).resolve().parents[1] / "app"


def _is_default_getattr(node: ast.AST, modules: set[str]) -> bool:
    if not (
        isinstance(node, ast.Call)
        and isinstance(node.func, ast.Name)
        and node.func.id == "getattr"
        and len(node.args) == 3
        and isinstance(node.args[1], ast.Constant)
        and isinstance(node.args[1].value, str)
    ):
        return False
    target = node.args[0]
    return not (isinstance(target, ast.Name) and target.id in modules)


def _imported_modules(tree: ast.AST) -> set[str]:
    names: set[str] = set()
    for node in ast.walk(tree):
        if isinstance(node, ast.Import):
            names.update((alias.asname or alias.name).split(".")[0] for alias in node.names)
    return names


def _used_as_callable(scope: ast.AST) -> tuple[set[str], list[ast.AST]]:
    """作用域里被调用或交给 ``callable()`` 的局部名，以及这样用到的表达式。"""

    names: set[str] = set()
    exprs: list[ast.AST] = []
    for node in ast.walk(scope):
        if not isinstance(node, ast.Call):
            continue
        used = [node.func]
        if isinstance(node.func, ast.Name) and node.func.id == "callable" and node.args:
            used.append(node.args[0])
        exprs.extend(used)
        names.update(expr.id for expr in used if isinstance(expr, ast.Name))
    return names, exprs


def probe_violations(source: str) -> list[int]:
    """返回违规的 ``getattr`` 行号。"""

    tree = ast.parse(source)
    modules = _imported_modules(tree)
    violations: set[int] = set()
    scopes = [
        tree,
        *(n for n in ast.walk(tree) if isinstance(n, ast.FunctionDef | ast.AsyncFunctionDef)),
    ]
    for scope in scopes:
        called_names, called_exprs = _used_as_callable(scope)
        for expr in called_exprs:
            if _is_default_getattr(expr, modules):
                violations.add(expr.lineno)
        for node in ast.walk(scope):
            if (
                isinstance(node, ast.Assign | ast.NamedExpr | ast.AnnAssign)
                and node.value is not None
                and _is_default_getattr(node.value, modules)
            ):
                targets = node.targets if isinstance(node, ast.Assign) else [node.target]
                if any(isinstance(t, ast.Name) and t.id in called_names for t in targets):
                    violations.add(node.value.lineno)
    return sorted(violations)


def test_app_has_no_optional_hook_probes() -> None:
    violations = [
        f"{path.relative_to(_APP_DIR.parent)}:{lineno}"
        for path in sorted(_APP_DIR.rglob("*.py"))
        for lineno in probe_violations(path.read_text(encoding="utf-8"))
    ]
    assert violations == [], "契约方法直接调用；可选能力在装配期显式声明（见 AGENTS「禁止的写法」）"


def test_detector_flags_probes_and_spares_data_attributes() -> None:
    flagged = """
def a(obj):
    getattr(obj, "close", None)()

def b(obj):
    if callable(getattr(obj, "close", None)):
        pass

def c(obj):
    hook = getattr(obj, "on_done", None)
    if hook is not None:
        hook()

def d(obj):
    if callable(release := getattr(obj, "release", None)):
        release()
"""
    assert probe_violations(flagged) == [3, 6, 10, 15]

    spared = """
import os

def a(exc):
    return getattr(exc, "errno", None)

def b(pid):
    killpg = getattr(os, "killpg", None)
    if killpg is not None:
        killpg(pid, 9)

def c(obj, name):
    return getattr(obj, name)()
"""
    assert probe_violations(spared) == []
