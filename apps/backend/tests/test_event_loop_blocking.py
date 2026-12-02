"""主事件循环上不做阻塞 IO：别的线程长时间占着库或配置文件时，事件循环照常运转（SSE、调度、其他会话不受牵连）。

约定（AGENTS.md「后端架构」）：领域 service 与 CRUD 一律同步；async 只留给真要等待的边界，其中的同步段经
``asyncio.to_thread``；HTTP 路由不等待就写 ``def``（FastAPI 放进线程池）。这里用心跳量事件循环的最长停顿，
在真实链路上守住几条最容易出事的路径，再用一条静态守卫挡住「async 路由里只有同步调用」。
"""

from __future__ import annotations

import ast
import asyncio
import threading
import time
from pathlib import Path

import httpx

from app.storage.store_engines import main_db_factory
from app.storage.write_transaction import begin_immediate
from tests.test_configuration_proposal import _proposed, _row, _transport
from tests.test_reporting import _runs, _send, _until, derived  # noqa: F401

# ruff: noqa: F811 - derived 是从 test_reporting 导入的夹具
# 心跳每 50ms 一次；停顿超过这个值就说明事件循环被占住了（无竞争时实测约 0.06s）。
STALL_LIMIT = 0.3
HOLD_SECONDS = 1.5


class _Heartbeat:
    def __init__(self) -> None:
        self.gaps: list[float] = []

    async def run(self) -> None:
        last = time.monotonic()
        while True:
            await asyncio.sleep(0.05)
            now = time.monotonic()
            self.gaps.append(now - last)
            last = now

    @property
    def worst(self) -> float:
        return max(self.gaps, default=0.0)


def _hold_db(seconds: float, held: threading.Event) -> None:
    """另一个线程里的写事务占着库（如删除长会话的级联删除、分叉复制）。"""
    with begin_immediate(main_db_factory()):
        held.set()
        time.sleep(seconds)


async def _while_db_is_held(action, seconds: float = HOLD_SECONDS):  # type: ignore[no-untyped-def]
    held = threading.Event()
    writer = asyncio.get_running_loop().run_in_executor(None, _hold_db, seconds, held)
    await asyncio.to_thread(held.wait)
    beat = _Heartbeat()
    task = asyncio.create_task(beat.run())
    try:
        result = await action()
    finally:
        await writer
        task.cancel()
    return beat.worst, result


class _SlowStreamingModel:
    """逐片流出 40 片文字，片间 50ms。"""

    def __init__(self) -> None:
        self.child_gate = asyncio.Event()

    async def stream(self, messages, *, tools):  # type: ignore[no-untyped-def]
        from tests.model_fixtures import stream_frames

        for frame in stream_frames([{"content": f"片{i} "} for i in range(40)]):
            await asyncio.sleep(0.05)
            yield frame

    async def close(self) -> None:
        pass


async def test_a_streaming_run_does_not_stall_the_loop_while_the_db_is_busy(derived) -> None:
    derived.model = _SlowStreamingModel()

    async def run() -> str:
        _send(derived.parent.id, derived.model_config.id, "写一段话")
        await _until(
            derived.parent.id,
            lambda: _runs(derived.parent.id)
            and _runs(derived.parent.id)[-1].status in {"completed", "failed"},
        )
        return _runs(derived.parent.id)[-1].status

    stall, status = await _while_db_is_held(run)
    assert stall < STALL_LIMIT and status == "completed"


async def test_an_http_route_does_not_stall_the_loop_while_the_db_is_busy(derived) -> None:
    from app.app import app as http_app
    from tests.http_test_support import TRUSTED_HEADERS

    async def mark_read() -> int:
        transport = httpx.ASGITransport(app=http_app)
        async with httpx.AsyncClient(
            transport=transport, base_url="http://t", headers=TRUSTED_HEADERS
        ) as client:
            response = await client.post(f"/sessions/{derived.parent.id}/read")
        return response.status_code

    stall, status = await _while_db_is_held(mark_read)
    assert stall < STALL_LIMIT and status == 200


async def test_applying_a_proposal_does_not_stall_the_loop_while_a_config_file_is_locked(
    derived,
) -> None:
    from app.assistant_transport.request import ApplyConfigurationRequest
    from app.assistant_transport.request.configuration_proposal_request import (
        ProposalItemSelection,
    )
    from app.service.configuration.proposal.targets.environment import EnvironmentTarget

    change = {"type": "environment", "key": "DEFAULT_LANGUAGE", "value": "en"}
    await _proposed(derived, {"title": "改语言", "changes": [change], "secrets": []})
    held = threading.Event()

    def other_writer() -> None:  # 配置页正在保存，占着 .env 的锁
        with EnvironmentTarget("DEFAULT_LANGUAGE").locked():
            held.set()
            time.sleep(HOLD_SECONDS)

    threading.Thread(target=other_writer, daemon=True).start()
    await asyncio.to_thread(held.wait)
    beat = _Heartbeat()
    task = asyncio.create_task(beat.run())
    try:
        await _transport().apply_configuration(
            derived.parent.id,
            "call-propose-0",
            ApplyConfigurationRequest(
                items=[ProposalItemSelection(id="i1")], modelConfigId=derived.model_config.id
            ),
        )
    finally:
        task.cancel()
    assert beat.worst < STALL_LIMIT
    outcome = _row(derived.parent.id, "call-propose-0").metadata.configuration_outcome
    assert outcome.items[0].result == "applied"


def test_async_routes_actually_await_something() -> None:
    """``async def`` 路由里全是同步调用时会直接跑在事件循环上：不等待的路由一律写 ``def``。"""

    backend = Path(__file__).resolve().parents[1]
    files = [*(backend / "app" / "api").rglob("*.py"), backend / "app/assistant_transport/api.py"]
    offenders = []
    for path in files:
        for node in ast.walk(ast.parse(path.read_text(encoding="utf-8"))):
            if not isinstance(node, ast.AsyncFunctionDef) or not any(
                isinstance(d, ast.Call)
                and isinstance(d.func, ast.Attribute)
                and d.func.attr in {"get", "post", "put", "patch", "delete"}
                for d in node.decorator_list
            ):
                continue
            if not any(
                isinstance(n, ast.Await | ast.AsyncFor | ast.AsyncWith) for n in ast.walk(node)
            ):
                offenders.append(f"{path.relative_to(backend)}:{node.lineno} {node.name}")
    assert offenders == []
