"""请求被拒的领域异常基类：service、core 与工具层抛出，HTTP 边界只在一处映射。

请求按契约被拒（状态冲突、输入不成立、寻址不到、依赖暂不可用）时，领域代码抛它的子类，路由不再逐个
``except``：全局处理器（``app/api/errors/request_rejected_handler.py``）按 ``kind`` 取状态码、按
``code`` / ``message`` / ``retryable`` 与 :meth:`RequestRejected.extra_detail` 构造结构化错误体，并记一条日志。

``kind`` 只表达被拒的类别，与 HTTP 无关；状态码是接入层的事实。``message`` 面向用户，``str(exc)`` 是诊断
细节（路径、id、缺失资源），只进日志——两者可以相同，但不要把诊断细节放进 ``message``。

子类只继承 ``RequestRejected``，不兼做 ``ValueError`` / ``RuntimeError``：否则沿途为别的用途写的内置异常
兜底会把它接走，每处兜底都得先记得放行。路由不按子类各自映射、子类不混入内置异常，都由
``tests/test_http_error_shape_guard.py`` 守着。
"""

from __future__ import annotations

from enum import StrEnum
from typing import Any


class RejectionKind(StrEnum):
    """被拒的类别：输入不成立、目标不存在、与当前状态冲突、依赖暂不可用。"""

    INVALID = "invalid"
    NOT_FOUND = "not_found"
    CONFLICT = "conflict"
    UNAVAILABLE = "unavailable"


class RequestRejected(Exception):
    """请求被拒的领域异常基类。

    ``code`` 是稳定的机器码（前端按它分支），``kind`` 与 ``retryable`` 由子类按类或按实例声明；缺失即契约
    写错，处理器读到时 ``AttributeError`` 暴露。``retryable`` 表示「刷新状态或稍后重试可能成功」。
    """

    code: str
    kind: RejectionKind
    retryable: bool = False

    def __init__(self, message: str, *, diagnostic: str | None = None) -> None:
        super().__init__(diagnostic or message)
        self.message = message

    def extra_detail(self) -> dict[str, Any]:
        """错误体里除 ``code`` / ``message`` / ``retryable`` 之外的结构化明细；多数错误没有。"""
        return {}
