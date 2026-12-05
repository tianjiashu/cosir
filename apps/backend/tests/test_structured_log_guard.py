"""写法守卫：后端日志一律是结构化事件（AGENTS「日志打印与排查」）。

``log.<level>("稳定的_snake_case_事件名", extra={"msg": "给人看的说明", "data": {...}})``：

- 事件名是字面量：日志按它检索与统计，拼出来的名字 grep 不到，变化的部分放进 ``data``；
- ``extra`` 是字面量 dict，必须带 ``msg``，只允许 ``msg`` / ``data`` 两个键（其余字段会散落成
  ``LogRecord`` 属性，格式化器不认）；
- 级别要变时用 ``log.log(level, ...)``，不把 ``log.info`` 之类赋给别名再调用，否则本守卫看不到。

只检查从仓内日志叶子模块导入 ``log`` 的模块。事件名起得好不好、``data`` 带得够不够查不了，归评审。

日志叶子模块按路径后缀 ``.logging.logger`` 认，不写死完整模块名：包曾从 ``app.config`` 迁到
``app.common.config``，写死的旧路径让本守卫安静地一个文件都不查（自测与守卫共用同一个旧常量，
所以自测一直通过）。``test_detector_covers_the_real_log_module`` 守着「推导出来的范围不是空的」。
"""

from __future__ import annotations

import ast
import re
from pathlib import Path

_APP_DIR = Path(__file__).resolve().parents[1] / "app"
_LOG_MODULE_SUFFIX = ".logging.logger"
_LEVEL_METHODS = {"debug", "info", "warning", "error", "exception", "critical"}
_EVENT = re.compile(r"[a-z][a-z0-9_]*")
_EXTRA_KEYS = {"msg", "data"}


def _imports_log(tree: ast.AST) -> bool:
    return any(
        isinstance(node, ast.ImportFrom)
        and node.module is not None
        and node.module.endswith(_LOG_MODULE_SUFFIX)
        and any(alias.name == "log" for alias in node.names)
        for node in ast.walk(tree)
    )


def _is_log_method(node: ast.AST) -> bool:
    return (
        isinstance(node, ast.Attribute)
        and isinstance(node.value, ast.Name)
        and node.value.id == "log"
        and node.attr in _LEVEL_METHODS | {"log"}
    )


def _call_problem(call: ast.Call) -> str | None:
    assert isinstance(call.func, ast.Attribute)
    args = call.args[1:] if call.func.attr == "log" else call.args
    if len(args) != 1:
        return "位置参数只有事件名（级别调用 log.log 时另有 level）"
    event = args[0]
    if not (isinstance(event, ast.Constant) and isinstance(event.value, str)):
        return "事件名必须是字面量"
    if not _EVENT.fullmatch(event.value):
        return f"事件名不是 snake_case：{event.value}"
    extra = next((kw.value for kw in call.keywords if kw.arg == "extra"), None)
    if not isinstance(extra, ast.Dict):
        return "缺少字面量 extra={...}"
    keys = {key.value if isinstance(key, ast.Constant) else None for key in extra.keys}
    if "msg" not in keys:
        return "extra 缺少 msg"
    if not keys <= _EXTRA_KEYS:
        return f"extra 只允许 msg / data：{sorted(map(str, keys - _EXTRA_KEYS))}"
    return None


def log_problems(source: str) -> list[str]:
    """返回 ``行号: 问题`` 列表。"""

    tree = ast.parse(source)
    if not _imports_log(tree):
        return []
    calls = {id(node.func): node for node in ast.walk(tree) if isinstance(node, ast.Call)}
    problems: list[str] = []
    for node in ast.walk(tree):
        if not _is_log_method(node):
            continue
        call = calls.get(id(node))
        if call is None:
            problems.append(f"{node.lineno}: log 方法不要取别名，级别要变用 log.log(level, ...)")
        elif (problem := _call_problem(call)) is not None:
            problems.append(f"{node.lineno}: {problem}")
    return sorted(problems, key=lambda item: int(item.split(":")[0]))


def test_app_logs_are_structured_events() -> None:
    violations = [
        f"{path.relative_to(_APP_DIR.parent)}:{problem}"
        for path in sorted(_APP_DIR.rglob("*.py"))
        for problem in log_problems(path.read_text(encoding="utf-8"))
    ]
    assert violations == []


def test_detector_covers_the_real_log_module() -> None:
    """覆盖范围必须落在本仓当前的 ``log`` 模块上：否则路径一变，主用例就在空集上通过。"""

    covered = [
        path.relative_to(_APP_DIR.parent)
        for path in _APP_DIR.rglob("*.py")
        if _imports_log(ast.parse(path.read_text(encoding="utf-8")))
    ]
    message = "没有任何文件被判为使用 log：日志叶子模块路径推导失效，守卫在空转"
    assert covered, message


def test_detector_flags_each_shape() -> None:
    source = """
from app.common.config.logging.logger import log

def ok(level, name):
    log.info("tool_started", extra={"msg": "工具开始", "data": {"name": name}})
    log.log(level, "tool_finished", extra={"msg": "工具结束"})

def bad(kind, extra):
    log.info("terminal_" + kind, extra={"msg": "x"})
    log.info("Tool Started", extra={"msg": "x"})
    log.info("tool_started", extra={"data": {}})
    log.info("tool_started", extra=extra)
    log.info("tool_started", extra={"msg": "x", "session_id": 1})
    emit = log.warning
    log.info("tool_%s", kind, extra={"msg": "x"})
"""
    lines = [int(item.split(":")[0]) for item in log_problems(source)]
    assert lines == [9, 10, 11, 12, 13, 14, 15]
