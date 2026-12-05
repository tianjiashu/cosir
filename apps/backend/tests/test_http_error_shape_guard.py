"""写法守卫：HTTP 错误体只有一种形状，领域被拒只在一处映射（AGENTS「本机 HTTP 与 Assistant Transport」）。

在 ``app/api`` 与 ``app/assistant_transport`` 下（``app/api/errors/`` 是构造点，除外）：

- 不直接构造 ``HTTPException``：字符串 ``detail`` 没有 code，前端只能按英文原文猜，结构化错误一律经
  ``api_error`` / ``not_found``；
- ``except`` 不捕获 ``RequestRejected`` 家族：领域被拒由全局处理器按 ``kind`` 映射，路由各写一份会让状态码、
  文案与 ``retryable`` 再次分叉。

全仓 ``app/`` 里家族成员只继承家族成员，不混入 ``ValueError`` / ``RuntimeError`` 等：混入后沿途为别的用途写的
内置异常兜底会把被拒接走（曾经每处兜底都要先写一句放行）。

家族名单由 AST 从 ``app/`` 里继承关系推导（不维护手写清单）。WebSocket 路由把领域错误转成帧，不是 HTTP
映射，进带理由的白名单；白名单条目不再命中即失败，过期的例外不能留着。
"""

from __future__ import annotations

import ast
from pathlib import Path

_BACKEND = Path(__file__).resolve().parents[1]
_APP = _BACKEND / "app"
_SCANNED = (_APP / "api", _APP / "assistant_transport")
_CONSTRUCTION_POINT = _APP / "api" / "errors"
_ROOT = "RequestRejected"

# (相对 backend 的路径, 捕获的类名) → 理由
_ALLOWED_CATCHES: dict[tuple[str, str], str] = {
    (
        "app/api/terminal_stream_api.py",
        "TerminalError",
    ): "WebSocket 帧协议：终端错误转成 error 帧或按码关闭",
    (
        "app/api/terminal_stream_api.py",
        "TerminalSessionResyncRequiredError",
    ): "WebSocket 帧协议：转成 resync_required 帧",
    (
        "app/api/terminal_stream_api.py",
        "TerminalWorkerBackpressureError",
    ): "WebSocket 帧协议：输入背压按帧告知前端",
}


def _base_names(node: ast.ClassDef) -> set[str]:
    names: set[str] = set()
    for base in node.bases:
        if isinstance(base, ast.Name):
            names.add(base.id)
        elif isinstance(base, ast.Attribute):
            names.add(base.attr)
    return names


def rejected_family(trees: list[ast.AST]) -> set[str]:
    """``RequestRejected`` 及其全部（间接）子类的类名，按类名做不动点推导。"""
    classes = [
        (node.name, _base_names(node))
        for tree in trees
        for node in ast.walk(tree)
        if isinstance(node, ast.ClassDef)
    ]
    family = {_ROOT}
    while True:
        grown = family | {name for name, bases in classes if bases & family}
        if grown == family:
            return family
        family = grown


def _caught_names(handler: ast.ExceptHandler) -> list[str]:
    if handler.type is None:
        return []
    nodes = handler.type.elts if isinstance(handler.type, ast.Tuple) else [handler.type]
    names: list[str] = []
    for node in nodes:
        if isinstance(node, ast.Name):
            names.append(node.id)
        elif isinstance(node, ast.Attribute):
            names.append(node.attr)
    return names


def mixed_bases(trees: list[ast.AST], family: set[str]) -> list[tuple[str, set[str]]]:
    """家族里混入了非家族基类的类：``(类名, 混入的基类名)``。"""
    return [
        (node.name, outside)
        for tree in trees
        for node in ast.walk(tree)
        if isinstance(node, ast.ClassDef)
        and node.name in family
        and node.name != _ROOT
        and (outside := _base_names(node) - family)
    ]


def violations(relpath: str, tree: ast.AST, family: set[str]) -> list[tuple[str, int, str]]:
    """一个模块里的违规：``(路径, 行号, 说明)``；白名单命中的捕获以说明 ``allowed:<类名>`` 返回，供过期核对。"""
    found: list[tuple[str, int, str]] = []
    for node in ast.walk(tree):
        if isinstance(node, ast.Call):
            func = node.func
            name = (
                func.id
                if isinstance(func, ast.Name)
                else func.attr
                if isinstance(func, ast.Attribute)
                else ""
            )
            if name == "HTTPException":
                found.append(
                    (relpath, node.lineno, "constructs HTTPException; use api_error / not_found")
                )
        elif isinstance(node, ast.ExceptHandler):
            for caught in _caught_names(node):
                if caught not in family:
                    continue
                if (relpath, caught) in _ALLOWED_CATCHES:
                    found.append((relpath, node.lineno, f"allowed:{caught}"))
                else:
                    found.append(
                        (relpath, node.lineno, f"catches {caught}; let the global handler map it")
                    )
    return found


def _app_trees() -> dict[str, ast.AST]:
    return {
        path.relative_to(_BACKEND).as_posix(): ast.parse(path.read_text(encoding="utf-8"))
        for path in sorted(_APP.rglob("*.py"))
    }


def _scanned(relpath: str) -> bool:
    path = _BACKEND / relpath
    return any(path.is_relative_to(root) for root in _SCANNED) and not path.is_relative_to(
        _CONSTRUCTION_POINT
    )


def _scan() -> list[tuple[str, int, str]]:
    trees = _app_trees()
    family = rejected_family(list(trees.values()))
    return [
        hit
        for relpath, tree in trees.items()
        if _scanned(relpath)
        for hit in violations(relpath, tree, family)
    ]


def test_family_is_derived_from_inheritance() -> None:
    family = rejected_family(list(_app_trees().values()))
    for name in (
        "DeletionBusyError",
        "SessionNotDeletableError",
        "SessionForkConflictError",
        "SessionCommandConflictError",
        "UserInputRejectedError",
        "ImageNormalizationError",
        "UserTerminalSessionTypeError",
        "TerminalError",
        "TerminalWorkerProtocolError",
        "ConfigurationRevisionConflict",
        "SkillImportConflict",
    ):
        assert name in family


def test_api_layers_build_errors_only_through_construction_point() -> None:
    hits = [hit for hit in _scan() if not hit[2].startswith("allowed:")]
    assert hits == []


def test_allowed_catches_are_still_needed() -> None:
    used = {
        (path, reason.removeprefix("allowed:"))
        for path, _, reason in _scan()
        if reason.startswith("allowed:")
    }
    assert set(_ALLOWED_CATCHES) - used == set()


# ---- 反例：守卫本身要抓得住 ----

_FAMILY_SOURCE = """
class RequestRejected(Exception): ...
class TerminalError(RequestRejected): ...
class TerminalWorkerUnavailableError(TerminalError): ...
class SessionCommandConflictError(RequestRejected): ...
"""


def _check(source: str, relpath: str = "app/api/sample_api.py") -> list[str]:
    family = rejected_family([ast.parse(_FAMILY_SOURCE)])
    return [reason for _, _, reason in violations(relpath, ast.parse(source), family)]


def test_counterexample_http_exception_construction() -> None:
    assert _check("raise HTTPException(404, 'session not found')") != []
    assert _check("raise fastapi.HTTPException(status_code=400, detail='x')") != []


def test_counterexample_catching_family_members() -> None:
    assert (
        _check(
            "try:\n    f()\nexcept SessionCommandConflictError as exc:\n    raise api_error(409, exc.code, str(exc))"
        )
        != []
    )
    assert (
        _check("try:\n    f()\nexcept (KeyError, errors.TerminalWorkerUnavailableError):\n    pass")
        != []
    )
    assert _check("try:\n    f()\nexcept RequestRejected as exc:\n    log(exc)\n    raise") != []
    assert _check("try:\n    f()\nexcept RequestRejected:\n    raise\nexcept ValueError:\n    g()") != []


def test_family_does_not_mix_in_builtin_exceptions() -> None:
    trees = list(_app_trees().values())
    assert mixed_bases(trees, rejected_family(trees)) == []


def test_counterexample_mixed_in_builtin_exception() -> None:
    tree = ast.parse(_FAMILY_SOURCE + "class Stale(RequestRejected, ValueError): ...\n")
    assert mixed_bases([tree], rejected_family([tree])) == [("Stale", {"ValueError"})]


def test_allowed_shapes_pass() -> None:
    assert _check("from fastapi import HTTPException\n") == []
    assert (
        _check(
            "try:\n    f()\nexcept KeyError as exc:\n    raise api_error(404, 'X', 'y') from exc"
        )
        == []
    )


def test_allow_list_marks_instead_of_failing() -> None:
    reasons = _check(
        "try:\n    f()\nexcept TerminalError:\n    send()", relpath="app/api/terminal_stream_api.py"
    )
    assert reasons == ["allowed:TerminalError"]
