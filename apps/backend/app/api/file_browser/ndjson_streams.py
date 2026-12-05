"""文件浏览接口的 NDJSON 流响应：搜索结果逐批交出，变化推送是长连接。

搜索流启动之后 HTTP 状态码已经发出，读取出错只能以一条错误帧结束；错误帧的形状随搜索种类不同，由路由传入。
"""

import asyncio
import json
import threading
from collections.abc import AsyncGenerator, AsyncIterator, Callable, Iterator

from fastapi import Request
from fastapi.responses import StreamingResponse

from app.server_stopping import server_stopping
from app.service.file_browser import FileConflictError, WatchedPaths

_HEADERS = {"Cache-Control": "no-store"}
_MEDIA_TYPE = "application/x-ndjson"


def _line(value: object) -> bytes:
    return (json.dumps(value, ensure_ascii=False) + "\n").encode()


def name_search_error(_exc: Exception) -> dict[str, object]:
    """文件名搜索（工作区与本机同形）流内出错时的最后一帧：不带原因，只提示检查目录与隐藏配置。"""
    return {"error": "搜索期间目录或隐藏配置不可用，请检查后重试"}


def text_search_error(exc: Exception) -> dict[str, object]:
    """文件内查找流内出错时的最后一帧：原因交给前端，并标记查找已结束。"""
    return {"error": str(exc), "complete": True, "matches": []}


def search_response(
    request: Request,
    pages: Iterator[dict[str, object]],
    cancelled: threading.Event,
    error_frame: Callable[[Exception], dict[str, object]],
) -> StreamingResponse:
    """逐批交出搜索结果、客户端断开即置位 ``cancelled``；流内的读取错误以 ``error_frame`` 给出的一帧结束。"""

    async def stream() -> AsyncIterator[bytes]:
        try:
            while not await request.is_disconnected():
                batch = await asyncio.to_thread(next, pages, None)
                if batch is None:
                    break
                yield _line(batch)
        except (OSError, UnicodeError, ValueError, FileConflictError) as exc:
            yield _line(error_frame(exc))
        finally:
            cancelled.set()

    return StreamingResponse(stream(), media_type=_MEDIA_TYPE, headers=_HEADERS)


def watch_response(watched: WatchedPaths) -> StreamingResponse:
    """变化推送的 NDJSON 长连接：连上先推 ``ready``（前端整体重读），之后每有变化推一次 ``changed``。

    基准在 ``ready`` 之前取好（``WatchedPaths`` 构造时），前端重读与比对之间不漏变化；客户端断开时 Starlette
    取消这个协程，没有需要释放的登记。后端关闭时随通告结束，不等关闭时限（见 ``app.server_stopping``）。
    """

    async def stream() -> AsyncGenerator[bytes, None]:
        yield _line({"type": "ready"})
        async for _ in watched.changes():
            yield _line({"type": "changed"})

    return StreamingResponse(
        server_stopping.until(stream()),
        media_type=_MEDIA_TYPE,
        headers=_HEADERS,
    )
