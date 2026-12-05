"""文件浏览接口的磁盘读取：同步 IO 移进工作线程（事件循环上不做阻塞 IO），错误经 ``file_errors`` 映射。"""

import asyncio
import threading
from collections.abc import Callable
from typing import TypeVar

from fastapi import Request

from app.api.errors.error_body import api_error
from app.api.file_browser.errors import file_errors

T = TypeVar("T")


async def run_read(operation: Callable[[], T]) -> T:
    """有界的一次读取（元数据、正文、隐藏设置）：放进工作线程，不随客户端断开取消。"""
    with file_errors():
        return await asyncio.to_thread(operation)


async def run_cancellable_read(request: Request, operation: Callable[[threading.Event], T]) -> T:
    """可能很长的读取（目录扫描、旧编码定位）：客户端断开时置位取消信号，后台线程据此停止遍历，不会继续扫整盘。"""
    cancelled = threading.Event()
    work = asyncio.create_task(run_read(lambda: operation(cancelled)))
    try:
        while not work.done():
            await asyncio.wait({work}, timeout=0.1)
            if await request.is_disconnected():
                raise api_error(499, "REQUEST_CANCELLED", "文件请求已取消")
        return await work
    finally:
        cancelled.set()
        if not work.done():
            work.cancel()
