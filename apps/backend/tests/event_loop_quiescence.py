"""等事件循环上的被测协程真正停下（pytest 插件，由 ``tests/conftest.py`` 的 ``pytest_plugins`` 注册）。

驱动 actor、调度这类常驻协程的用例，要在「它该做的都做完了」之后才断言，包括断言「什么都没发生」（没开
Run、没投递）。推进路径上的同步段都经 ``asyncio.to_thread`` 进线程（AGENTS.md「后端架构」：事件循环上不
做阻塞 IO），所以不能靠数 ``asyncio.sleep(0)`` 估计：循环空转 ``sleep(0)`` 时一直握着 GIL，工作线程要等
解释器的切换间隔（默认 5ms）才拿得到 GIL，几十次让出远不到 5ms，线程还没开始跑，让出就数完了——机器
越快越容易错过，宏观上表现为平台、负载相关的偶发失败。

这里改为记事实：夹具 ``event_loop_quiescence`` 把 ``asyncio.to_thread`` 换成计数包装（原样委托，仍是真
线程），``settle()`` 在有跳转在途时真等待（循环阻塞在 selector 上、交出 GIL），在途为零后再连续让出若干次
都没有新的跳转，才算静止。看不到的：测试自己开的线程、``run_in_executor``、``call_soon_threadsafe`` 之外的
线程回调——用到它们的用例要自己等对应事实。
"""

from __future__ import annotations

import asyncio
from collections.abc import Callable, Iterator
from typing import Any, TypeVar

import pytest

_T = TypeVar("_T")

# 在途为零后还要连续让出的次数：覆盖跳转之间纯协程的接力（线程返回 → 协程续跑 → 置位事件 → 另一个任务
# 醒来再发起跳转），每一棒只占一两次让出。
_IDLE_YIELDS = 20
# 有跳转在途时每次真等待的时长：只为让循环阻塞、把 GIL 交给工作线程，不是估计线程要跑多久。
_THREAD_WAIT_S = 0.001
_SETTLE_TIMEOUT_S = 5.0


class ThreadHops:
    """数 ``asyncio.to_thread`` 的在途调用，供 ``settle`` 判断事件循环是否静止。"""

    def __init__(self, original: Callable[..., Any]) -> None:
        self._original = original
        self._in_flight = 0

    async def to_thread(self, func: Callable[..., _T], /, *args: Any, **kwargs: Any) -> _T:
        # 计数只在循环线程上增减（协程里），不需要锁。
        self._in_flight += 1
        try:
            return await self._original(func, *args, **kwargs)
        finally:
            self._in_flight -= 1

    async def settle(self) -> None:
        """等到没有在途跳转、且连续 ``_IDLE_YIELDS`` 次让出都没有新的跳转；超时即失败，不静默放行。"""

        loop = asyncio.get_running_loop()
        deadline = loop.time() + _SETTLE_TIMEOUT_S
        idle = 0
        while idle < _IDLE_YIELDS:
            if loop.time() > deadline:
                raise AssertionError(
                    f"事件循环 {_SETTLE_TIMEOUT_S}s 内没有静止：仍有 {self._in_flight} 个 to_thread 在途"
                )
            if self._in_flight:
                idle = 0
                await asyncio.sleep(_THREAD_WAIT_S)
            else:
                idle += 1
                await asyncio.sleep(0)


_installed: ThreadHops | None = None


@pytest.fixture
def event_loop_quiescence(monkeypatch: pytest.MonkeyPatch) -> Iterator[ThreadHops]:
    """本用例内的 ``asyncio.to_thread`` 计数；收尾由 monkeypatch 还原。"""

    global _installed
    hops = ThreadHops(asyncio.to_thread)
    monkeypatch.setattr(asyncio, "to_thread", hops.to_thread)
    _installed = hops
    try:
        yield hops
    finally:
        _installed = None


async def settle() -> None:
    """等当前用例的事件循环静止；用例必须用了 ``event_loop_quiescence`` 夹具，否则直接报错，不退化成数让出。"""

    if _installed is None:
        raise RuntimeError("settle() 需要 event_loop_quiescence 夹具（pytest.mark.usefixtures）")
    await _installed.settle()
