"""上下文占用（快照顶层 ``contextUsage``）：事实源只有 context 里的模型响应行。

端到端用例走真实 actor、workflow、SQLite 与 projector，只替换模型流；每次都核对实时与冷重建一致。
"""

import asyncio
import dataclasses
from collections.abc import AsyncIterator, Callable
from datetime import UTC, datetime
from typing import Any

import pytest

from app.assistant_transport.projection.context_usage_projection import (
    latest_context_usage,
    plan_model_response_committed,
)
from app.assistant_transport.service.assistant_transport_service import AssistantTransportService
from app.assistant_transport.state.conversation_state_context_usage import validate_context_usage
from app.assistant_transport.state.conversation_state_snapshot import empty_snapshot
from app.core.agents.agent_runtime_config import AgentRuntimeConfig
from app.core.agents.structured_output_spec import StructuredOutputSpec
from app.core.events import ModelResponseCommittedEvent
from app.core.llm_provider.base.model_response import ModelResponse
from app.core.llm_provider.base.model_usage import ModelUsage
from app.models.message_context.message_metadata.assistant_message_metadata import (
    AssistantMessageMetadata,
)
from app.models.message_context.session_context import SessionContextRecord
from app.service import depends
from tests.live_cold_support import LiveColdEnv, tool_call
from tests.model_fixtures import stream_frames

_READ = {"path": "a.txt"}


def _usage(input_tokens: int | None, output_tokens: int | None, **details: int) -> ModelUsage:
    usage = ModelUsage.of(input_tokens=input_tokens, output_tokens=output_tokens, **details)
    assert usage is not None
    return usage


def _row(
    sequence: int,
    usage: ModelUsage | None,
    *,
    run_id: int | None = 1,
    window: int | None = 1000,
    include: bool = True,
    shown: bool = True,
) -> SessionContextRecord:
    return SessionContextRecord(
        id=sequence,
        session_id=1,
        run_id=run_id,
        message={"role": "assistant", "content": "x"},
        metadata=AssistantMessageMetadata(usage=usage, context_window=window),
        include_in_context=include,
        project_to_transport=shown,
        sequence=sequence,
        turn=1,
        created_at=datetime(2026, 1, 1, tzinfo=UTC),
        updated_at=datetime(2026, 1, 1, tzinfo=UTC),
    )


def _input(measured: Any) -> tuple[int, int | None] | None:
    return (
        None if measured is None else (measured["usage"]["input_tokens"], measured["windowTotal"])
    )


def test_rebuild_takes_the_last_response_still_in_context() -> None:
    rows = [
        _row(3, _usage(300, 1), window=64_000),
        _row(1, _usage(100, 1)),
        _row(2, _usage(200, 1)),
        # 中断的草稿、撤回移出的行不占上下文，哪怕序号更大。
        _row(4, _usage(400, 1), include=False),
        # 没报告用量、把输入记成 0 的厂商：沿用更早的一次，不归零。
        _row(5, None),
        _row(6, _usage(0, 9)),
        _row(7, _usage(None, 9)),
    ]
    assert _input(latest_context_usage(rows)) == (300, 64_000)
    assert latest_context_usage([]) is None
    assert latest_context_usage([_row(1, None), _row(2, _usage(5, 1), include=False)]) is None


def test_inherited_and_hidden_rows_still_occupy_the_context() -> None:
    """分叉继承的行没有 Run、委派复制的行不展示，但都会发给模型。"""
    rows = [_row(1, _usage(100, 1), run_id=None), _row(2, _usage(200, 1), run_id=None, shown=False)]
    assert _input(latest_context_usage(rows)) == (200, 1000)


def test_a_row_without_a_recorded_window_keeps_its_usage() -> None:
    measured = latest_context_usage([_row(1, _usage(100, 1), window=None)])
    assert _input(measured) == (100, None)
    validate_context_usage(measured)


def test_a_commit_replaces_the_whole_measurement() -> None:
    """新值更小、明细缺失也整份替换：逐项留大值会拼出不属于任何一次请求的数字。"""
    state = empty_snapshot()

    def commit(usage: ModelUsage | None, window: int | None = 1000) -> None:
        event = ModelResponseCommittedEvent(
            session_id=1, run_id=1, usage=usage, context_window=window
        )
        for mutation in plan_model_response_committed(event, state):
            mutation.apply_to(state)

    commit(_usage(500, 90, cache_hit_tokens=400, reasoning_tokens=50))
    commit(_usage(300, 7), window=200_000)
    assert state["contextUsage"] == {
        "usage": {
            "input_tokens": 300,
            "output_tokens": 7,
            "total_tokens": 307,
            "cache_hit_tokens": None,
            "cache_write_tokens": None,
            "cache_miss_tokens": None,
            "reasoning_tokens": None,
        },
        "windowTotal": 200_000,
    }
    before = dict(state["contextUsage"])
    commit(None)
    commit(_usage(0, 3))
    assert state["contextUsage"] == before


@pytest.mark.parametrize(
    "broken",
    [
        {},
        {"usage": None, "windowTotal": 1},
        {"usage": _usage(1, 1).model_dump(), "windowTotal": 0},
        {"usage": {**_usage(1, 1).model_dump(), "input_tokens": -1}, "windowTotal": 1},
        {"usage": {"input_tokens": 1}, "windowTotal": 1},
    ],
)
def test_contract_rejects_malformed_measurements(broken: Any) -> None:
    with pytest.raises(ValueError):
        validate_context_usage(broken)


def _step(
    deltas: list[dict[str, Any]],
    finish: str | None,
    prompt: int,
    completion: int,
    before: Callable[[], Any] | None = None,
) -> Callable[[], AsyncIterator[Any]]:
    async def frames() -> AsyncIterator[Any]:
        if before is not None:
            result = before()
            if asyncio.iscoroutine(result):
                await result
        usage = {"prompt_tokens": prompt, "completion_tokens": completion}
        for frame in stream_frames(deltas, finish_reason=finish, usage=usage):
            yield frame

    return frames


def _read(call_id: str) -> list[dict[str, Any]]:
    return [{"tool_calls": [tool_call(call_id, "read_file", _READ)]}]


def _pair(state: dict[str, Any]) -> tuple[int, int] | None:
    measured = state["contextUsage"]
    if measured is None:
        return None
    return measured["usage"]["input_tokens"], measured["usage"]["output_tokens"]


async def test_every_step_updates_it_while_the_run_is_still_going(
    backend_env, tmp_path, monkeypatch
):
    """每步提交后就更新，不等 Run 结束；此刻冷重建（重开页面、后端重启）读到同一个值。"""
    (tmp_path / "a.txt").write_text("x")
    seen: list[tuple[str, Any, Any]] = []

    def observe() -> None:
        live = env.live()
        seen.append((live["activity"]["status"], _pair(live), _pair(env.cold())))

    env = LiveColdEnv(
        tmp_path,
        monkeypatch,
        [
            _step(_read("c1"), "tool_calls", 1000, 800, observe),
            _step(_read("c2"), "tool_calls", 2000, 30, observe),
            _step([{"content": "完成"}], "stop", 2100, 5, observe),
        ],
    )
    try:
        env.send()
        await env.until("completed")
        assert seen == [
            ("running", None, None),
            ("running", (1000, 800), (1000, 800)),
            ("running", (2000, 30), (2000, 30)),
        ]
        assert _pair(env.live()) == (2100, 5)
        assert env.live()["contextUsage"]["windowTotal"] == 96_000
        env.assert_parity()
    finally:
        await env.close()


async def test_a_new_run_keeps_the_occupancy_until_its_first_step(
    backend_env, tmp_path, monkeypatch
):
    seen: list[Any] = []
    env = LiveColdEnv(
        tmp_path,
        monkeypatch,
        [
            _step([{"content": "一"}], "stop", 1000, 10),
            _step([{"content": "二"}], "stop", 1100, 4, lambda: seen.append(_pair(env.live()))),
        ],
    )
    try:
        env.send("一")
        await env.until("completed")
        env.send("二")
        async with asyncio.timeout(8):
            while not seen:  # noqa: ASYNC110 - 第二步开始没有可等的事件
                await asyncio.sleep(0.02)
        await env.until("completed")
        assert seen == [(1000, 10)]
        assert _pair(env.live()) == (1100, 4)
        env.assert_parity()
    finally:
        await env.close()


async def test_stopping_mid_response_keeps_the_last_committed_step(
    backend_env, tmp_path, monkeypatch
):
    (tmp_path / "a.txt").write_text("x")
    streaming = asyncio.Event()

    async def hang() -> AsyncIterator[Any]:
        for frame in stream_frames([{"content": "半截"}], finish_reason=None):
            yield frame
            streaming.set()
            await asyncio.sleep(30)

    env = LiveColdEnv(tmp_path, monkeypatch, [_step(_read("c1"), "tool_calls", 1000, 8), hang])
    try:
        env.send()
        await asyncio.wait_for(streaming.wait(), 8)
        await AssistantTransportService().cancel(env.session.id)
        await env.until("cancelled")
        assert _pair(env.live()) == (1000, 8)
        env.assert_parity()
    finally:
        await env.close()


async def test_a_refused_response_does_not_count(backend_env, tmp_path, monkeypatch):
    """厂商拒绝作答的响应不进上下文：占用停在上一条有效响应。"""
    env = LiveColdEnv(
        tmp_path,
        monkeypatch,
        [
            _step([{"content": "一"}], "stop", 1000, 10),
            _step([{"content": "不能"}], "content_filter", 5000, 1),
        ],
    )
    try:
        env.send("一")
        await env.until("completed")
        env.send("二")
        await env.until("failed")
        assert _pair(env.live()) == (1000, 10)
        env.assert_parity()
    finally:
        await env.close()


async def test_a_cut_off_response_does_not_count_before_the_continuation(
    backend_env, tmp_path, monkeypatch
):
    """流被截断、没有结束原因的响应不进上下文：续写开始时占用还是更早那条的，续写提交后才换新。"""
    seen: list[Any] = []
    env = LiveColdEnv(
        tmp_path,
        monkeypatch,
        [
            _step([{"content": "一"}], "stop", 1000, 10),
            _step([{"content": "半截"}], None, 7000, 900),
            _step(
                [{"content": "完整"}],
                "stop",
                1200,
                5,
                lambda: seen.append((_pair(env.live()), _pair(env.cold()))),
            ),
        ],
    )
    try:
        env.send("一")
        await env.until("completed")
        env.send("二")
        async with asyncio.timeout(8):
            while _pair(env.live()) != (1200, 5):  # noqa: ASYNC110 - 等续写提交
                await asyncio.sleep(0.02)
        await env.until("completed")
        assert seen == [((1000, 10), (1000, 10))]
        env.assert_parity()
    finally:
        await env.close()


async def test_the_structured_output_branch_does_not_count(backend_env, tmp_path, monkeypatch):
    """支线请求不写 context：哪怕用量更大，占用仍是主线最后一条响应。"""
    resolve = AgentRuntimeConfig.resolve.__func__
    spec = StructuredOutputSpec.model_validate({"name": "r", "json_schema": {"type": "object"}})
    monkeypatch.setattr(
        AgentRuntimeConfig,
        "resolve",
        classmethod(
            lambda cls, *args, **kwargs: dataclasses.replace(
                resolve(cls, *args, **kwargs), structured_output=spec
            )
        ),
    )
    env = LiveColdEnv(tmp_path, monkeypatch, [_step([{"content": "一"}], "stop", 1000, 10)])
    committed: list[ModelResponseCommittedEvent] = []
    project = env.state.apply_planned

    def record(event):
        if isinstance(event, ModelResponseCommittedEvent):
            committed.append(event)
        return project(event)

    monkeypatch.setattr(env.state, "apply_planned", record)

    async def complete_json(_messages, *, tools):
        return ModelResponse(
            message={"role": "assistant", "content": '{"a":1}'}, usage=_usage(99_999, 9)
        )

    env.model.complete_json = complete_json
    try:
        env.send()
        run = await env.until("completed")
        assert run.final_output == '{"a":1}'
        assert [event.usage.input_tokens for event in committed] == [1000]
        assert _pair(env.live()) == (1000, 10)
        env.assert_parity()
    finally:
        await env.close()


async def test_withdrawing_a_turn_gives_the_occupancy_back(backend_env, tmp_path, monkeypatch):
    env = LiveColdEnv(
        tmp_path,
        monkeypatch,
        [
            _step([{"content": "一"}], "stop", 1000, 10),
            _step([{"content": "二"}], "stop", 9000, 700),
        ],
    )
    service = AssistantTransportService()

    async def withdraw_latest() -> None:
        target = depends.get_session_context_service().latest_user_input(env.session.id)
        await service.withdraw(env.session.id, target.message_id)

    try:
        env.send("一")
        await env.until("completed")
        env.send("二")
        async with asyncio.timeout(8):
            while _pair(env.live()) != (9000, 700):  # noqa: ASYNC110 - 等第二个 Run 的响应提交
                await asyncio.sleep(0.02)
        await env.until("completed")
        await withdraw_latest()
        assert _pair(env.live()) == (1000, 10)
        env.assert_parity()
        await withdraw_latest()
        assert _pair(env.live()) is None
        env.assert_parity()
    finally:
        await env.close()


async def test_a_fork_shows_the_occupancy_it_inherited(backend_env, tmp_path, monkeypatch):
    env = LiveColdEnv(
        tmp_path,
        monkeypatch,
        [
            _step([{"content": "一"}], "stop", 1000, 10),
            _step([{"content": "二"}], "stop", 2000, 20),
        ],
    )
    try:
        env.send("一")
        await env.until("completed")
        env.send("二")
        async with asyncio.timeout(8):
            while _pair(env.live()) != (2000, 20):  # noqa: ASYNC110 - 等第二个 Run 的响应提交
                await asyncio.sleep(0.02)
        await env.until("completed")
        sessions = depends.get_session_service()
        first = await sessions.fork_session(env.session.id, turn=1)
        second = await sessions.fork_session(env.session.id, turn=2)
        assert env.cold(first.id)["contextUsage"]["windowTotal"] == 96_000
        assert _pair(env.cold(first.id)) == (1000, 10)
        assert _pair(env.cold(second.id)) == (2000, 20)
    finally:
        await env.close()
