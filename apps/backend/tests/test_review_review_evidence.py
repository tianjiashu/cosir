"""审查取证：驱动停止作用域与取消登记表的边界行为。临时文件，审查结束即删。"""

from __future__ import annotations

import asyncio
import threading

import pytest

from app.core.workflow.cancel import drive_stop_scope
from app.core.workflow.cancel.drive_stop_scope import DriveStopScope
from app.core.workflow.cancel.run_cancellation_registry import RunCancellationRegistry
from app.core.workflow.nodes.node_outcome import RunStopped

pytestmark = pytest.mark.asyncio

_SESSION = 7


@pytest.fixture
def registry(monkeypatch) -> RunCancellationRegistry:
    registry = RunCancellationRegistry()
    monkeypatch.setattr(drive_stop_scope, "cancellation_registry", registry)
    return registry


async def test_request_cancel_to_a_closed_loop_raises_out_of_request_cancel(
    registry,
) -> None:
    """证据 T1：订阅方的循环已关闭时，request_cancel 的唤醒分发抛 RuntimeError。

    场景：工具线程 / HTTP 线程打停止信号，而订阅它的驱动循环已在进程关闭中被关掉。
    """
    loop_holder: dict[str, asyncio.AbstractEventLoop] = {}
    ready = threading.Event()

    def run_foreign_loop() -> None:
        loop = asyncio.new_event_loop()
        loop_holder["loop"] = loop
        ready.set()
        loop.run_forever()
        loop.close()

    thread = threading.Thread(target=run_foreign_loop, daemon=True)
    thread.start()
    ready.wait()
    foreign_loop = loop_holder["loop"]

    # 在外部循环上注册一个订阅者（模拟一个仍挂着 DriveStopScope 的驱动），然后关掉这个循环。
    registry_wake = lambda: None  # noqa: E731
    with registry._lock:
        registry._listeners.setdefault(_SESSION, []).append((foreign_loop, registry_wake))

    foreign_loop.call_soon_threadsafe(foreign_loop.stop)
    thread.join(timeout=2)
    assert not foreign_loop.is_running()

    with pytest.raises(RuntimeError, match="Event loop is closed"):
        registry.request_cancel(_SESSION)

    # 信号本身已经记上（分发在记录之后），但 request_cancel 向调用方抛了异常。
    assert registry.is_cancelled(_SESSION)


async def test_swallowed_cancel_is_still_converted_to_run_stopped(registry) -> None:
    """证据 T2：等待内部吞掉 CancelledError（SDK 自己收敛）时，作用域退出仍转成 RunStopped。"""

    async def body() -> None:
        async with DriveStopScope(_SESSION, "test"):
            started.set()
            try:
                await asyncio.Event().wait()
            except asyncio.CancelledError:
                # 模拟 SDK 捕获取消并自行返回（不再上抛）。
                return

    started = asyncio.Event()
    waiter = asyncio.create_task(body())
    await started.wait()
    registry.request_cancel(_SESSION)
    with pytest.raises(RunStopped):
        await asyncio.wait_for(waiter, 1)
    # 作用域认领了这次取消，task 上不残留。
    assert waiter.cancelling() == 0
