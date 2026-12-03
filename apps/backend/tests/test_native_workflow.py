"""直接验证业务循环边界，不依赖图框架的节点重放。"""

from types import SimpleNamespace
from unittest.mock import AsyncMock

import pytest

import app.core.workflow.workflow as module
from app.core.tool.schemas import AwaitMessages, ToolObservation
from app.core.workflow.execution_state.react_execution_state import ReactExecutionState
from app.core.workflow.execution_state.react_route import ReactRoute
from app.core.workflow.execution_state.tool_batch import ToolBatch
from app.models.run.run_status import RunTransition
from tests.model_fixtures import model_response
from tests.runtime_context_stub import admitting, run_state_stub, runtime_stub


@pytest.fixture
def loop(monkeypatch):
    progress = []
    calls = []
    context = SimpleNamespace(
        begin_run=lambda *args: None,
        latest_notice=lambda _kind: None,
        # 驱动开始时推导未了结事项要问它；这里没有等用户决定的调用。
        awaiting_decision_calls=lambda: [],
        load_message=lambda: [
            {"role": "user", "content": "问题"},
            {"role": "assistant", "content": "自然回答"},
        ],
    )
    # 未了结事项的另一个来源（派生 Session）要读库；本文件不涉及派生。
    monkeypatch.setattr(
        "app.core.workflow.notices.drive_notices.OutstandingWork.of",
        classmethod(lambda _cls, _id: SimpleNamespace(commands=(), sessions=())),
    )
    model = SimpleNamespace(close=AsyncMock())
    run = SimpleNamespace(id=1, session_id=2, execution_data=ReactExecutionState(), usage=None)
    operations = runtime_stub(
        run=run,
        session=SimpleNamespace(id=run.session_id),
        agent=SimpleNamespace(max_steps=10, structured_output=None, model=None),
        request_tools=admitting(frozenset({"review"})),
        run_state=run_state_stub(
            save_execution=lambda _run_id, value: progress.append(value),
            transition=lambda _run_id, transition, **k: calls.append(transition.name.lower()),
        ),
        session_space=SimpleNamespace(
            session_tool_schemas=(),
            session_deferred_schemas=(),
            get_context_manager=lambda **k: context,
        ),
    )

    async def prepare_input(state):
        """message_queue 并入节点替身：不触碰真实 message_queue，只记录经过并流向 model。"""
        if not operations.cancelled:
            calls.append("queue")
        return {"next_node": ReactRoute.MODEL}

    monkeypatch.setattr(module, "_prepare_input_node", prepare_input)
    monkeypatch.setattr(
        module,
        "build_chat_model",
        lambda _settings: model,
    )
    return SimpleNamespace(
        run=run, ops=operations, progress=progress, calls=calls, model=model, context=context
    )


@pytest.mark.asyncio
async def test_queue_only_at_model_boundary_and_end_stops_driving(loop, monkeypatch):
    count = 0

    async def model(state):
        nonlocal count
        count += 1
        loop.calls.append("model")
        return {
            "step_count": count,
            "next_node": ReactRoute.TOOLS if count == 1 else ReactRoute.END,
        }

    async def tools(state):
        loop.calls.append("tools")
        return {"next_node": ReactRoute.OBSERVE}

    async def observe(state):
        loop.calls.append("observe")
        return {"next_node": ReactRoute.PREPARE_INPUT}

    monkeypatch.setattr(module, "_model_node", model)
    monkeypatch.setattr(module, "_tools_node", tools)
    monkeypatch.setattr(module, "_observe_node", observe)
    await module.ReactLikeWorkflow().run(loop.ops)
    # 终态由产出节点就地落定，loop 到 END 只停止驱动；每次模型请求前先经 prepare_input 并入 message_queue。
    assert loop.calls == ["queue", "model", "tools", "observe", "queue", "model"]
    loop.model.close.assert_awaited_once()


@pytest.mark.asyncio
async def test_cancelled_resume_does_not_replay_old_tools(loop, monkeypatch):
    # 上一次驱动停在 tools 前、批次里还有调用与挂起观察：新驱动必须从空批次开始。
    loop.run.execution_data = ReactExecutionState(
        step_count=3,
        next_node=ReactRoute.TOOLS,
        batch=ToolBatch(
            calls=[
                {
                    "id": "old",
                    "type": "function",
                    "function": {"name": "review", "arguments": "{}"},
                }
            ],
            observations=[
                ToolObservation(
                    tool_name="review",
                    status="success",
                    tool_call_id="old",
                    waiting=AwaitMessages(),
                )
            ],
        ),
    )
    seen: list[ReactExecutionState] = []

    async def model(state):
        seen.append(state)
        return {"next_node": ReactRoute.END}

    monkeypatch.setattr(module, "_model_node", model)
    monkeypatch.setattr(
        module, "_tools_node", AsyncMock(side_effect=AssertionError("工具不应重放"))
    )
    await module.ReactLikeWorkflow().run(loop.ops)
    # 断言放在节点外：节点内的 AssertionError 会被 workflow 的失败边界吞成 Run 失败。
    [state] = seen
    assert state.step_count == 3
    assert state.step_limit == 3 + 10
    assert state.batch == ToolBatch()
    assert loop.progress[0].step_count == 3


@pytest.mark.asyncio
async def test_suspend_ends_driving_without_another_model_request(loop, monkeypatch):
    """observe 落定挂起后返回 END：本次驱动结束，不再并入队列、不再请求模型。"""

    async def model(state):
        loop.calls.append("model")
        return {"next_node": ReactRoute.TOOLS}

    async def tools(state):
        loop.calls.append("tools")
        return {"next_node": ReactRoute.OBSERVE}

    async def observe(state):
        loop.calls.append("observe")
        return {"next_node": ReactRoute.END}

    monkeypatch.setattr(module, "_model_node", model)
    monkeypatch.setattr(module, "_tools_node", tools)
    monkeypatch.setattr(module, "_observe_node", observe)
    await module.ReactLikeWorkflow().run(loop.ops)
    assert loop.calls == ["queue", "model", "tools", "observe"]
    loop.model.close.assert_awaited_once()


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "outcome",
    [
        "success",
        "invalid",
        "error",
        "late_cancel",
        "persist_error",
        "missing_context",
        "tools",
        "tools_empty",
        "truncated",
    ],
)
async def test_structured_output_updates_completed_run_result(loop, monkeypatch, outcome):
    """主线先完成；结构化支线成功只替换最终输出，失败（含结果写入失败）只记录失败原因。

    成功后必须立即结束：回归点是成功写入后又落到失败写入，把 end_reason 覆盖成失败。
    """
    from app.core.workflow.execution_state.execution_scope import _runtime_context

    loop.ops.agent.structured_output = SimpleNamespace(
        name="result", json_schema={"type": "object", "required": ["ok"]}
    )
    loop.ops.session = SimpleNamespace(id=2, workspace_id=1)
    timeline = []
    updates = []

    def finish(transition, **kwargs):
        assert transition is RunTransition.COMPLETE
        timeline.append(("complete", kwargs["final_output"]))
        return SimpleNamespace(status="completed")

    def update(**kwargs):
        timeline.append(("update", kwargs.get("final_output"), kwargs.get("end_reason")))
        updates.append(kwargs)
        if outcome == "persist_error" and kwargs.get("final_output") is not None:
            raise OSError("storage unavailable")
        return SimpleNamespace(status="completed")

    if outcome == "missing_context":

        def missing_context():
            raise RuntimeError("context unavailable")

        loop.context.load_message = missing_context

    loop.ops.run_state.transition = lambda _run_id, transition, **kwargs: finish(
        transition, **kwargs
    )
    loop.ops.run_state.update_completed_result = lambda _run_id, **kwargs: update(**kwargs)

    async def model(state):
        runtime = _runtime_context()
        # 主线先完成：落定 completed 后再走结构化支线。
        assert (
            runtime.run_state.transition(
                runtime.run.id,
                RunTransition.COMPLETE,
                usage_stats=runtime.usage_stats,
                final_output="自然回答",
            )
            is not None
        )
        return {"next_node": ReactRoute.STRUCTURED_OUTPUT}

    async def complete_json(messages, *, tools):
        assert timeline == [("complete", "自然回答")]
        loop.calls.append("format")
        # 支线带与主线相同的请求工具集，才能接上提示词缓存前缀。
        assert tools.admitted == frozenset({"review"})
        assert all(message.get("content") is not None for message in messages)
        assert all(
            not message.get("tool_calls") for message in messages if message["role"] == "assistant"
        )
        if outcome in {"tools", "tools_empty"}:
            return model_response(
                '{"ok":true}' if outcome == "tools" else None,
                tool_calls=[
                    {
                        "id": "unexpected",
                        "type": "function",
                        "function": {"name": "write_file", "arguments": "{}"},
                    }
                ],
            )
        if outcome == "error":
            raise ConnectionError("provider unavailable")
        if outcome == "late_cancel":
            loop.ops.cancelled = True
        return model_response(
            '{"ok":true}' if outcome != "invalid" else "invalid",
            finish_reason="length" if outcome == "truncated" else "stop",
            usage={"prompt_tokens": 9, "completion_tokens": 1},
        )

    loop.model.complete_json = complete_json
    monkeypatch.setattr(module, "_model_node", model)
    await module.ReactLikeWorkflow().run(loop.ops)
    assert loop.calls.count("format") == (
        0 if outcome == "missing_context" else 4 if outcome in {"invalid", "tools_empty"} else 1
    )
    # 正文合规即采纳：多余 tool_calls 与 length 截断都不丢弃可用结果。
    if outcome in {"success", "late_cancel", "tools", "truncated"}:
        assert len(updates) == 1
        assert updates[0]["final_output"] == '{"ok":true}'
        assert updates[0].get("end_reason") is None
    elif outcome == "persist_error":
        # 结构化结果没能落库：记一次失败原因，不保留成功写入的假象。
        assert [update.get("end_reason") for update in updates] == [
            None,
            "structured_output_failed",
        ]
    else:
        assert len(updates) == 1
        assert updates[0]["end_reason"] == "structured_output_failed"
        assert updates[0].get("final_output") is None
    assert timeline[0] == ("complete", "自然回答")
    # 支线请求的用量并入 Run 的用量快照，随结果一起写回。
    if outcome in {"success", "late_cancel", "truncated", "invalid", "persist_error"}:
        assert updates[-1]["usage_stats"].to_dict()["total_tokens"] == 10
    loop.model.close.assert_awaited_once()
