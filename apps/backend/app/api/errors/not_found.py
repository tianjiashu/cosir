"""「寻址不到」的 HTTP 映射：service 按约定抛 ``KeyError``，路由在这里收成结构化 404。

只包住寻址那一段调用，不做全局 ``KeyError`` 处理：程序缺陷里的 ``KeyError`` 会被吞成 404、误导排查。
"""

from collections.abc import Iterator
from contextlib import AbstractContextManager, contextmanager

from app.api.errors.error_body import api_error


@contextmanager
def not_found(code: str, message: str) -> Iterator[None]:
    """块内的 ``KeyError`` 转成 404 ``{code, message}``；其余异常原样上浮。"""
    try:
        yield
    except KeyError as exc:
        raise api_error(404, code, message) from exc


def session_not_found() -> AbstractContextManager[None]:
    """按 Session 寻址的路由共用的 404：同一概念全仓一个码、一句文案。"""
    return not_found("SESSION_NOT_FOUND", "会话不存在")


def workspace_not_found() -> AbstractContextManager[None]:
    """按工作区寻址的路由共用的 404。"""
    return not_found("WORKSPACE_NOT_FOUND", "工作区不存在")
