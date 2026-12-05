"""结构化 HTTP 错误体的唯一构造点。

全仓只有一种形状：``{"detail": {"code", "message", "retryable"?, ...附加字段}}``，前端 ``parseHttpError`` 只认
这一种。领域里按契约被拒的请求抛 ``RequestRejected`` 子类，由全局处理器（``request_rejected_handler``）
经 :func:`error_detail` 构造；寻址不到经 ``not_found``；其余由路由经 :func:`api_error` 抛出；直接返回响应的
异常处理器（请求校验）经 :func:`error_detail` 取内容。都不自己拼 dict，路由也不直接构造 ``HTTPException``
（``tests/test_http_error_shape_guard.py`` 守着）。外层 ``detail`` 由全局 HTTPException 处理器包上
（``middleware/api_logging.py``）。
"""

from __future__ import annotations

from typing import Any

from fastapi import HTTPException


def error_detail(
    code: str, message: str, *, retryable: bool | None = None, **extra: Any
) -> dict[str, Any]:
    """错误体 ``detail`` 的内容。

    ``message`` 面向用户，不放路径、堆栈等诊断细节（那些进日志）。``retryable`` 只在调用方有判断时给出；
    ``extra`` 是少数错误需要的结构化明细（如配置中心的 ``conflict``、``current_revision``）。
    """
    detail: dict[str, Any] = {"code": code, "message": message, **extra}
    if retryable is not None:
        detail["retryable"] = retryable
    return detail


def api_error(
    status_code: int, code: str, message: str, *, retryable: bool | None = None, **extra: Any
) -> HTTPException:
    """构造一个结构化错误，调用方 ``raise api_error(...) from exc``；参数同 :func:`error_detail`。"""
    return HTTPException(
        status_code=status_code, detail=error_detail(code, message, retryable=retryable, **extra)
    )
