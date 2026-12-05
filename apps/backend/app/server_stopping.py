"""「服务正在停止」：让长连接在后端关闭时自己结束。

uvicorn 关闭时只等现有连接自己结束：对还在流式发送的响应它只取消 keep-alive，不给应用发断开，等到
``timeout_graceful_shutdown`` 就取消任务、记 ERROR，lifespan 关闭排在这之后（uvicorn ``Server.shutdown``）。
长连接（侧栏状态推送、会话订阅、文件监听）只在客户端断开时结束，于是每次关闭都要白等满时限、被取消。
应用里原本没有「要停了」这件事实，lifespan 又来得太晚，所以由服务本身在关闭第一步通告：

- ``StopAnnouncingServer``：覆写 ``shutdown``，先通告再走 uvicorn 原流程；入口（``app.__main__``）用它代替
  ``uvicorn.run`` 里的 ``Server``。
- ``server_stopping.until(stream)``：长连接的产出经它转交，通告一到就收起产出、正常结束响应。uvicorn 随即
  等到连接结束，``timeout_graceful_shutdown`` 只剩兜底其他还在处理的请求。

新增长连接一律经 ``until`` 返回；有终点的流（搜索、下载）不需要。WebSocket 不在此列：uvicorn 关闭时会主动
给它们发关闭帧，应用照常收到断开。前端把流的正常结束当断线、退避重连（与连接被强断时相同）。
"""

from __future__ import annotations

import asyncio
import contextlib
import socket
from collections.abc import AsyncGenerator
from typing import TypeVar

import uvicorn

from app.common.config.logging.logger import log

_T = TypeVar("_T")


class ServerStopping:
    """进程级事实「服务正在停止」：只在事件循环线程上通告与等待，通告后不再撤回。"""

    def __init__(self) -> None:
        self._announced = False
        self._waiters: set[asyncio.Future[None]] = set()

    def announce(self) -> None:
        """服务开始关闭；唤醒全部等待方（重复通告无副作用）。"""

        self._announced = True
        for waiter in self._waiters:
            if not waiter.done():
                waiter.set_result(None)

    async def wait(self) -> None:
        if self._announced:
            return
        waiter: asyncio.Future[None] = asyncio.get_running_loop().create_future()
        self._waiters.add(waiter)
        try:
            await waiter
        finally:
            self._waiters.discard(waiter)

    async def until(self, stream: AsyncGenerator[_T, None]) -> AsyncGenerator[_T, None]:
        """逐项转交 ``stream`` 的产出，服务开始停止时收起它并正常结束。

        每取一项都与通告赛跑：长连接多数时间停在「等下一项」上，只在两项之间检查会一直等到心跳。收起时
        先取消进行中的那一步、再 ``aclose``，让 ``stream`` 的 ``finally``（退订）照常执行；客户端断开（本
        生成器被取消）走同一收尾。``stream`` 自己抛出的异常原样上浮。
        """

        stopping = asyncio.ensure_future(self.wait())
        step: asyncio.Future[_T] | None = None
        try:
            while True:
                step = asyncio.ensure_future(anext(stream))
                await asyncio.wait({step, stopping}, return_when=asyncio.FIRST_COMPLETED)
                if not step.done():
                    return
                try:
                    item = step.result()
                except StopAsyncIteration:
                    return
                step = None
                # 两边同时就绪时不再推：服务已在关闭（流自己的错误在上面已先上浮）。
                if stopping.done():
                    return
                yield item
        finally:
            stopping.cancel()
            if step is not None and not step.done():
                step.cancel()
                # 取消抛进 stream 的等待点，它的 finally 随之执行；这里只等它收完，取消本身不是错误。
                with contextlib.suppress(asyncio.CancelledError):
                    await step
            await stream.aclose()


server_stopping = ServerStopping()


class StopAnnouncingServer(uvicorn.Server):
    """关闭第一步先通告 ``server_stopping``，其余照 uvicorn 原流程（停止接受连接、等连接结束、lifespan）。"""

    async def shutdown(self, sockets: list[socket.socket] | None = None) -> None:
        server_stopping.announce()
        log.info(
            "server_stopping_announced",
            extra={"msg": "后端开始关闭，已通告长连接结束", "data": {}},
        )
        await super().shutdown(sockets)
