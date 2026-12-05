"""驱动停止作用域：停止信号当场打断等待，外部取消原样上浮，订阅随作用域退订。"""

from __future__ import annotations

import asyncio

import pytest

from app.core.workflow.cancel import drive_stop_scope
from app.core.workflow.cancel.drive_stop_scope import DriveStopScope
from app.core.workflow.cancel.run_cancellation_registry import RunCancellationRegistry
from app.core.workflow.nodes.node_outcome import RunStopped

pytestmark = pytest.mark.asyncio

_SESSION = 3


@pytest.fixture
def registry(monkeypatch) -> RunCancellationRegistry:
    registry = RunCancellationRegistry()
    monkeypatch.setattr(drive_stop_scope, "cancellation_registry", registry)
    return registry


async def _wait_forever(started: asyncio.Event) -> None:
    async with DriveStopScope(_SESSION, "test"):
        started.set()
        await asyncio.Event().wait()


@pytest.mark.parametrize("from_thread", [False, True])
async def test_signal_interrupts_the_wait(registry, from_thread) -> None:
    started = asyncio.Event()
    waiter = asyncio.create_task(_wait_forever(started))
    await started.wait()

    if from_thread:
        await asyncio.to_thread(registry.request_cancel, _SESSION)
    else:
        registry.request_cancel(_SESSION)

    with pytest.raises(RunStopped):
        await asyncio.wait_for(waiter, 1)
    # 认领了自己发的取消：task 没有残留的取消请求。
    assert waiter.cancelling() == 0
    assert registry._listeners == {}


async def test_signal_before_entry_never_starts_the_wait(registry) -> None:
    registry.request_cancel(_SESSION)
    entered = False

    with pytest.raises(RunStopped):
        async with DriveStopScope(_SESSION, "test"):
            entered = True

    assert not entered
    assert registry._listeners == {}


async def test_signal_after_the_last_suspension_is_seen_on_exit(registry) -> None:
    with pytest.raises(RunStopped):
        async with DriveStopScope(_SESSION, "test"):
            registry.request_cancel(_SESSION)


async def test_other_sessions_signal_does_not_interrupt(registry) -> None:
    async with DriveStopScope(_SESSION, "test"):
        registry.request_cancel(_SESSION + 1)
        await asyncio.sleep(0)


async def test_wait_errors_propagate_unchanged(registry) -> None:
    with pytest.raises(TimeoutError):
        async with DriveStopScope(_SESSION, "test"):
            raise TimeoutError


@pytest.mark.parametrize("stop_first", [False, True])
async def test_external_cancellation_is_not_swallowed(registry, stop_first) -> None:
    started = asyncio.Event()
    waiter = asyncio.create_task(_wait_forever(started))
    await started.wait()

    if stop_first:
        registry.request_cancel(_SESSION)
    waiter.cancel()

    with pytest.raises(asyncio.CancelledError):
        await waiter


async def test_interrupt_is_sent_once_so_cleanup_can_finish(registry) -> None:
    """被打断后的收尾（如 SDK 关流）再遇到升级的信号也不会被二次打断。"""
    started, cleaned = asyncio.Event(), asyncio.Event()
    release = asyncio.Event()

    async def wait_then_clean_up() -> None:
        async with DriveStopScope(_SESSION, "test"):
            try:
                started.set()
                await asyncio.Event().wait()
            finally:
                await release.wait()
                cleaned.set()

    waiter = asyncio.create_task(wait_then_clean_up())
    await started.wait()
    registry.request_cancel(_SESSION, "user")
    await asyncio.sleep(0)
    registry.request_cancel(_SESSION, "parent")
    await asyncio.sleep(0)
    release.set()

    with pytest.raises(RunStopped):
        await asyncio.wait_for(waiter, 1)
    assert cleaned.is_set()
