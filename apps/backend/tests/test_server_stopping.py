"""``ServerStopping.until``：长连接在服务停止时正常结束，且每条收尾路径都让流的 ``finally``（退订）执行。

真实后端的关闭路径见 ``test_backend_host_exit`` 的长连接用例；这里覆盖它测不到的分支：停在「等下一项」时
收到通告、客户端断开、流自己出错、通告早于订阅。
"""

from __future__ import annotations

import asyncio
from collections.abc import AsyncGenerator

import pytest

from app.server_stopping import ServerStopping


class _Stream:
    """长连接替身：产出 ``items`` 后一直等下去（像等下一次状态变化），记下 ``finally`` 是否执行。"""

    def __init__(self, *items: str, fail: Exception | None = None) -> None:
        self.items = items
        self.fail = fail
        self.closed = False

    async def run(self) -> AsyncGenerator[str, None]:
        try:
            for item in self.items:
                yield item
            if self.fail is not None:
                raise self.fail
            await asyncio.Event().wait()
        finally:
            self.closed = True


async def test_announcement_ends_a_stream_waiting_for_its_next_item() -> None:
    stopping, stream = ServerStopping(), _Stream("full")
    received: list[str] = []
    first = asyncio.Event()

    async def consume() -> None:
        async for item in stopping.until(stream.run()):
            received.append(item)
            first.set()

    consumer = asyncio.create_task(consume())
    await first.wait()
    stopping.announce()
    await asyncio.wait_for(consumer, 1)
    assert received == ["full"] and stream.closed


async def test_a_stream_opened_after_the_announcement_ends_at_once() -> None:
    stopping, stream = ServerStopping(), _Stream("full")
    stopping.announce()
    received = [item async for item in stopping.until(stream.run())]
    # 通告之后才订阅的连接不再推任何东西：服务已在关闭。
    assert received == [] and stream.closed


async def test_client_disconnect_still_runs_the_stream_cleanup() -> None:
    stopping, stream = ServerStopping(), _Stream("full")
    started = asyncio.Event()

    async def consume() -> None:
        async for _ in stopping.until(stream.run()):
            started.set()

    consumer = asyncio.create_task(consume())
    await started.wait()
    consumer.cancel()
    with pytest.raises(asyncio.CancelledError):
        await consumer
    assert stream.closed


async def test_stream_errors_surface_unchanged() -> None:
    stopping, stream = ServerStopping(), _Stream("full", fail=RuntimeError("broken"))
    with pytest.raises(RuntimeError, match="broken"):
        async for _ in stopping.until(stream.run()):
            pass
    assert stream.closed
