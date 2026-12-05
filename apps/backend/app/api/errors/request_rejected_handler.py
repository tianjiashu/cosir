"""``RequestRejected`` 的全局 HTTP 处理器：领域被拒到 HTTP 错误体的唯一映射。

路由不再逐个 ``except`` 领域异常：状态码只由 ``kind`` 决定，错误体只经 ``error_detail`` 构造，
``message`` 给用户、``str(exc)`` 只进日志。处理器在 ``request.state`` 上标记 ``exception_logged``，请求日志
middleware 据此不再重复打印 ``http_request_failed``。
"""

from fastapi import FastAPI
from fastapi.responses import JSONResponse
from starlette.requests import HTTPConnection

from app.api.errors.error_body import error_detail
from app.common.config.logging.logger import log
from app.models.errors.request_rejected import RejectionKind, RequestRejected

_STATUS_CODES = {
    RejectionKind.INVALID: 400,
    RejectionKind.NOT_FOUND: 404,
    RejectionKind.CONFLICT: 409,
    RejectionKind.UNAVAILABLE: 503,
}


def install_request_rejected_handler(app: FastAPI) -> None:
    """注册 ``RequestRejected`` 的全局处理器。

    只处理 HTTP 请求：WebSocket 路由自己把领域错误转成帧（如 ``terminal_stream_api``），漏出来的照旧上浮，
    不在这里伪造一个 HTTP 响应。
    """

    @app.exception_handler(RequestRejected)
    async def _request_rejected_handler(conn: HTTPConnection, exc: RequestRejected) -> JSONResponse:
        if conn.scope["type"] != "http":
            raise exc
        status_code = _STATUS_CODES[exc.kind]
        conn.state.exception_logged = True
        log.warning(
            "http_request_rejected",
            extra={
                "msg": "请求被拒",
                "data": {
                    "method": conn.scope["method"],
                    "path": conn.url.path,
                    "status_code": status_code,
                    "code": exc.code,
                    "kind": exc.kind.value,
                    "retryable": exc.retryable,
                    "error": str(exc)[:500],
                },
            },
        )
        return JSONResponse(
            status_code=status_code,
            content={
                "detail": error_detail(
                    exc.code, exc.message, retryable=exc.retryable, **exc.extra_detail()
                )
            },
        )
