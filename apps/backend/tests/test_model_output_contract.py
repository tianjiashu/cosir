"""模型输出收口契约：无完成原因的草稿只供展示，工具身份按注册表过滤。"""

import asyncio
from collections.abc import AsyncIterator
from dataclasses import replace
from types import SimpleNamespace
from typing import Any

import pytest

import app.core.workflow.nodes.model_stream_state_machine as streaming_module
from app.core.events import ModelResponseCommittedEvent
from app.core.llm_provider.base.invalid_model_response import InvalidModelResponse
from app.core.llm_provider.base.model_response import ModelResponse
from app.core.llm_provider.base.model_stream_frame import ModelStreamFrame
from app.core.llm_provider.model_factory import classify_model_failure
from app.core.workflow.execution_state.react_execution_state import ReactExecutionState
from app.core.workflow.execution_state.react_route import ReactRoute
from app.core.workflow.nodes import model_node as model_module
from app.core.workflow.run_failure import WorkflowRunFailure
from app.models.enums.error_kind import ErrorKind
from app.models.run.run_status import RunTransition
from tests.model_fixtures import model_response
from tests.runtime_context_stub import admitting, run_state_stub, runtime_stub


def _state(**overrides: Any) -> ReactExecutionState:
    """构造最小可执行的 ReAct graph state。"""

    values: dict[str, Any] = {
        "step_count": 1,
        "step_limit": 10,
        "next_node": ReactRoute.MODEL,
    }
    values.update(overrides)
    return ReactExecutionState(**values)


def _frame(response: ModelResponse, **signals: Any) -> ModelStreamFrame:
    """一帧流帧：累计响应加这一片的通道信号（``text_delta`` / ``reasoning`` / ``tool_delta``）。

    每帧给一份新的消息对象，与模型契约一致（持有方会就地改它）。
    """
    return ModelStreamFrame(
        response=replace(response, message=dict(response.message)),  # type: ignore[arg-type]
        **signals,
    )


class _ModelHarness:
    """节点测试直接注入流帧与累计响应；厂商分片的聚合与归一另由 ``test_openai_model`` 覆盖。

    ``frames`` 是逐帧的通道信号，每帧都带同一份累计响应 ``response``。
    """

    def __init__(
        self, response: ModelResponse, frames: list[dict[str, Any]] | None = None
    ) -> None:
        self.messages: list[Any] = []
        self.events: list[Any] = []
        self.completed = False
        self.completion_fields: dict[str, Any] = {}
        self.failed = False
        self._response = response
        # 显式传空列表表示「零帧流」，故不能写成 ``frames or [...]``（空列表会被默认值吞掉）。
        self._frames = frames if frames is not None else [{}]
        self.saved_responses: list[tuple[ModelResponse, bool]] = []
        self.abandoned: list[bool] = []

        def transition_run(transition: RunTransition, **kwargs: Any) -> object:
            if transition is RunTransition.COMPLETE:
                self.completed = True
                self.completion_fields = kwargs
            elif transition is RunTransition.FAIL:
                self.failed = True
            else:
                raise AssertionError(f"unexpected transition {transition}")
            return object()

        self.runtime_config = runtime_stub(
            request_tools=admitting(frozenset({"read_file"})),
            tool_definitions={"read_file": SimpleNamespace(name="read_file", display=None)},
            run_state=run_state_stub(
                transition=lambda _run_id, transition, **kw: transition_run(transition, **kw)
            ),
            model=SimpleNamespace(stream=self._astream),
            event_sink=self.events.append,
        )

        def add_message(message: Any, **_kwargs: Any) -> None:
            self.messages.append(message)

        def save_model_response(
            response: ModelResponse, *, context_window: int, include_in_context: bool
        ) -> Any:
            self.saved_responses.append((response, include_in_context))
            if include_in_context:
                self.messages.append(response.message)

            return SimpleNamespace(sequence=1, turn=1, message=response.message)

        self.runtime_context = SimpleNamespace(
            load_message=lambda: [],
            visible_result_facts=tuple,
            current_turn=1,
            add_message=add_message,
            save_model_response=save_model_response,
            abandon_model_response=lambda: self.abandoned.append(True),
            # 只有一条回复：最终回复就是刚保存的那条（多条回复的规则见 test_reply_body_rule）。
            reply_body=lambda _roles: ([1], self.messages[-1].get("content") or ""),
        )

    async def _astream(
        self, _messages: list[Any], **kwargs: Any
    ) -> AsyncIterator[ModelStreamFrame]:
        for signals in self._frames:
            yield _frame(self._response, **signals)


def _patch_model_runtime(monkeypatch: Any, harness: _ModelHarness) -> None:
    """把流式投影依赖绑定到测试桩。"""

    monkeypatch.setattr(streaming_module, "_message_context", lambda: harness.runtime_context)
    monkeypatch.setattr(streaming_module, "emit", harness.events.append)
    monkeypatch.setattr(model_module, "emit", harness.events.append)
    # 停下时的提醒另有用例（test_finish_reminder）；这里只测输出契约。
    monkeypatch.setattr(model_module, "finish_reminder", lambda _rc, _context: None)


def test_empty_model_stream_fails_loudly_without_finalizing(monkeypatch: Any) -> None:
    """模型一帧都没产出时 Run 以 ``model_invalid_response`` 失败，不得固化出一条空 assistant 消息。

    finally 统一收口展示，但空流不会产生持久化记录。
    """

    harness = _ModelHarness(model_response(content="", finish_reason=None), frames=[])
    _patch_model_runtime(monkeypatch, harness)
    monkeypatch.setattr(model_module, "_runtime_context", lambda: harness.runtime_config)
    monkeypatch.setattr(model_module, "_message_context", lambda: harness.runtime_context)

    with pytest.raises(InvalidModelResponse) as raised:
        asyncio.run(model_module._model_node(_state()))

    assert classify_model_failure(raised.value) is ErrorKind.MODEL_INVALID_RESPONSE
    assert harness.messages == [], "空流不得固化任何消息"
    assert harness.saved_responses == []


@pytest.mark.parametrize(
    "identities, expected_ids",
    [
        ([("", "read_file")], []),
        ([("   ", "read_file")], []),
        ([("call", "")], []),
        ([("call", "unknown_tool")], ["call"]),
        ([("call", "read_file"), ("", "write_file")], ["call"]),
        ([("call", "read_file"), ("call", "write_file")], ["call", "call"]),
    ],
)
def test_model_filters_unusable_calls_without_rejecting_batch(
    monkeypatch, identities, expected_ids
):
    """缺失身份的残片不进入 context；工具名（含不认识的）由后续执行层裁决。"""
    response = model_response(
        "说明",
        finish_reason="tool_calls",
        tool_calls=[
            {"id": call_id, "type": "function", "function": {"name": name, "arguments": "{}"}}
            for call_id, name in identities
        ],
    )
    harness = _ModelHarness(response)
    # 已注册但本轮禁用的调用仍留在模型协议中，由执行层拒绝。
    harness.runtime_config.tool_definitions["write_file"] = SimpleNamespace(
        name="write_file", display=None
    )
    monkeypatch.setattr(model_module, "_runtime_context", lambda: harness.runtime_config)
    monkeypatch.setattr(model_module, "_message_context", lambda: harness.runtime_context)
    _patch_model_runtime(monkeypatch, harness)

    result = asyncio.run(model_module._model_node(_state()))

    assert [call["id"] for call in harness.messages[-1].get("tool_calls", [])] == expected_ids
    assert result["next_node"] is (ReactRoute.TOOLS if expected_ids else ReactRoute.END)
    assert [included for _, included in harness.saved_responses] == [False, True]


def test_unknown_tool_call_goes_to_tools_even_without_finish_reason(monkeypatch):
    """只调了一个不认识的工具：不能当成没有调用（续写或落定），由准入门禁回一条错误观察让模型改正。"""
    response = model_response(
        "",
        finish_reason=None,
        tool_calls=[
            {"id": "unknown", "type": "function", "function": {"name": "other", "arguments": "{}"}}
        ],
    )
    harness = _ModelHarness(response)
    monkeypatch.setattr(model_module, "_runtime_context", lambda: harness.runtime_config)
    monkeypatch.setattr(model_module, "_message_context", lambda: harness.runtime_context)
    _patch_model_runtime(monkeypatch, harness)

    result = asyncio.run(model_module._model_node(_state()))

    assert result["next_node"] is ReactRoute.TOOLS
    assert [included for _, included in harness.saved_responses] == [False, True]


def test_finish_reason_completes_final_response(monkeypatch: Any) -> None:
    """没有工具调用时，完成原因与最终文本一起交给 Run 完成入口。"""

    message = model_response(content="已完成回答。", finish_reason="stop")
    harness = _ModelHarness(message)
    monkeypatch.setattr(model_module, "_runtime_context", lambda: harness.runtime_config)
    monkeypatch.setattr(model_module, "_message_context", lambda: harness.runtime_context)
    _patch_model_runtime(monkeypatch, harness)

    result = asyncio.run(model_module._model_node(_state()))

    assert result["next_node"] is ReactRoute.END
    # 最终回答在产出节点就地落定 completed，不再由 loop 二次落库。
    assert harness.completed is True
    assert harness.failed is False
    assert harness.completion_fields == {
        "response_sequences": [1],
        "final_output": "已完成回答。",
        "end_reason": "end",
    }
    assert [item["role"] for item in harness.messages] == ["assistant"]


@pytest.mark.parametrize("finish_reason", ["length", "provider_custom"])
def test_unfinished_stop_without_tool_calls_still_completes_run(
    monkeypatch: Any, finish_reason: str
) -> None:
    """到了输出上限或厂商给了不认识的原因：Run 照常完成，结局记归一后的 ``truncated``（不算最终回复）。"""

    message = model_response(content="回答到一半", finish_reason=finish_reason)
    harness = _ModelHarness(message)
    monkeypatch.setattr(model_module, "_runtime_context", lambda: harness.runtime_config)
    monkeypatch.setattr(model_module, "_message_context", lambda: harness.runtime_context)
    _patch_model_runtime(monkeypatch, harness)

    result = asyncio.run(model_module._model_node(_state()))

    assert result["next_node"] is ReactRoute.END
    assert harness.completed is True
    assert harness.failed is False
    assert harness.completion_fields == {
        "response_sequences": [1],
        "final_output": "回答到一半",
        "end_reason": "truncated",
    }
    assert [item["role"] for item in harness.messages] == ["assistant"]
    assert harness.runtime_config.mailbox.ordered() == []


def test_missing_finish_reason_does_not_complete_model_output(monkeypatch: Any) -> None:
    """Provider 未返回完成原因时，已有文本也不能直接标记为最终回答。"""

    message = model_response(content="未确认完成", finish_reason=None)
    harness = _ModelHarness(message)
    monkeypatch.setattr(model_module, "_runtime_context", lambda: harness.runtime_config)
    monkeypatch.setattr(model_module, "_message_context", lambda: harness.runtime_context)
    _patch_model_runtime(monkeypatch, harness)

    result = asyncio.run(model_module._model_node(_state()))

    assert result["next_node"] is ReactRoute.PREPARE_INPUT
    assert harness.completed is False
    # 展示行保留，但没有进入下一步模型的 canonical context。
    assert harness.messages == []
    assert [include for _, include in harness.saved_responses] == [False]
    # 续写提示是执行内通知：投进 mailbox、没有队列行，也不值得为它推进。
    [notice] = harness.runtime_config.mailbox.take_notices()
    assert notice.id is None
    assert notice.body.notice_kind == "model_continuation"
    assert not harness.runtime_config.mailbox.has_wakeable(1)


def test_empty_content_with_finish_reason_completes_run(monkeypatch: Any) -> None:
    """模型仅返回完成原因时，Run 也应完成并写入空的最终文本。"""

    harness = _ModelHarness(model_response(content="", finish_reason="stop"))
    monkeypatch.setattr(model_module, "_runtime_context", lambda: harness.runtime_config)
    monkeypatch.setattr(model_module, "_message_context", lambda: harness.runtime_context)
    _patch_model_runtime(monkeypatch, harness)

    result = asyncio.run(model_module._model_node(_state()))

    assert result["next_node"] is ReactRoute.END
    assert harness.completed is True
    assert harness.failed is False
    assert harness.completion_fields == {
        "response_sequences": [1],
        "final_output": "",
        "end_reason": "end",
    }


def test_end_turn_is_accepted_as_normal_finish_reason(monkeypatch: Any) -> None:
    """厂商用 ``end_turn`` 表示正常说完时，同样归一为 ``end``。"""

    message = model_response(content="完成。", finish_reason="end_turn")
    harness = _ModelHarness(message)
    monkeypatch.setattr(model_module, "_runtime_context", lambda: harness.runtime_config)
    monkeypatch.setattr(model_module, "_message_context", lambda: harness.runtime_context)
    _patch_model_runtime(monkeypatch, harness)

    result = asyncio.run(model_module._model_node(_state()))

    assert result["next_node"] is ReactRoute.END
    assert harness.completed is True
    assert harness.completion_fields["end_reason"] == "end"


@pytest.mark.parametrize(
    ("response", "failure_code", "placeholders"),
    [
        (
            model_response(content="不能回答", finish_reason="content_filter"),
            "model_content_blocked",
            [],
        ),
        (
            ModelResponse(
                message={"role": "assistant", "content": "装不下"},
                stop="context_full",
                stop_reason="model_context_window_exceeded",
            ),
            "model_context_window_exceeded",
            [],
        ),
        # 拒绝时即使带着调用也不执行：整条响应都不可用，预览过的调用收敛为取消占位。
        (
            model_response(
                "",
                finish_reason="content_filter",
                tool_calls=[
                    {
                        "id": "call",
                        "type": "function",
                        "function": {"name": "read_file", "arguments": "{}"},
                    }
                ],
            ),
            "model_content_blocked",
            ["call"],
        ),
    ],
)
def test_unusable_stop_fails_run_and_keeps_response_out_of_context(
    monkeypatch: Any, response: ModelResponse, failure_code: str, placeholders: list[str]
) -> None:
    """模型拒绝作答或上下文装不下：Run 以对应的模型错误失败，这条响应只留作展示、不进上下文。"""

    harness = _ModelHarness(response, [{"text_delta": "不"}])
    monkeypatch.setattr(model_module, "_runtime_context", lambda: harness.runtime_config)
    monkeypatch.setattr(model_module, "_message_context", lambda: harness.runtime_context)
    _patch_model_runtime(monkeypatch, harness)

    with pytest.raises(WorkflowRunFailure) as raised:
        asyncio.run(model_module._model_node(_state()))

    assert raised.value.failure_code == failure_code
    assert harness.completed is False
    assert [m["tool_call_id"] for m in harness.messages if m["role"] == "tool"] == placeholders
    assert not [m for m in harness.messages if m["role"] == "assistant"]
    assert [included for _, included in harness.saved_responses] == [False]
    assert harness.abandoned == [True]


def test_committed_response_reports_its_usage_and_window(monkeypatch: Any) -> None:
    """响应进上下文时发一次提交事件：带这次请求的归一用量（含写缓存）与所用模型的窗口。"""

    response = model_response(
        "完成。",
        usage={
            "prompt_tokens": 10,
            "completion_tokens": 2,
            "prompt_tokens_details": {"cached_tokens": 4, "cache_write_tokens": 3},
        },
    )
    harness = _ModelHarness(response)
    monkeypatch.setattr(model_module, "_runtime_context", lambda: harness.runtime_config)
    monkeypatch.setattr(model_module, "_message_context", lambda: harness.runtime_context)
    _patch_model_runtime(monkeypatch, harness)

    asyncio.run(model_module._model_node(_state()))

    [committed] = [e for e in harness.events if isinstance(e, ModelResponseCommittedEvent)]
    assert committed.context_window == 128_000
    assert committed.usage.model_dump() == {
        "input_tokens": 10,
        "output_tokens": 2,
        "total_tokens": 12,
        "cache_hit_tokens": 4,
        "cache_write_tokens": 3,
        "cache_miss_tokens": 6,
        "reasoning_tokens": None,
    }


@pytest.mark.parametrize("arguments", ['{"path":', "[1]", "null", '{"n":NaN}'])
def test_invalid_tool_arguments_reach_executor_unparsed(monkeypatch, arguments):
    """模型与 tools 节点都不解析参数：原始参数串原样交给执行器，由准入门禁判定。"""
    from unittest.mock import Mock

    from app.core.tool.schemas import ToolObservation
    from app.core.workflow.nodes import tools_node as tools_module

    response = model_response(
        "",
        finish_reason="tool_calls",
        tool_calls=[
            {
                "id": "call",
                "type": "function",
                "function": {"name": "read_file", "arguments": arguments},
            }
        ],
    )
    harness = _ModelHarness(response)
    monkeypatch.setattr(model_module, "_runtime_context", lambda: harness.runtime_config)
    monkeypatch.setattr(model_module, "_message_context", lambda: harness.runtime_context)
    _patch_model_runtime(monkeypatch, harness)
    patch = asyncio.run(model_module._model_node(_state()))
    assert patch["next_node"] == ReactRoute.TOOLS
    assert harness.messages[-1]["tool_calls"][0]["function"]["arguments"] == arguments
    assert patch["batch"].calls[0]["function"]["arguments"] == arguments
    run_call = Mock(return_value=ToolObservation(tool_name="read_file", status="success", tool_call_id="call"))
    monkeypatch.setattr(tools_module, "_execute_call", run_call)
    harness.runtime_config.tool_definitions["read_file"].user_decision = False
    monkeypatch.setattr(tools_module, "_runtime_context", lambda: harness.runtime_config)
    monkeypatch.setattr(tools_module, "_message_context", lambda: harness.runtime_context)
    asyncio.run(tools_module._tools_node(_state().model_copy(update=patch)))
    call = run_call.call_args.args[1]
    assert call.call_id == "call"
    assert call.arguments == arguments


@pytest.mark.parametrize("finish_reason", ["length", None])
def test_tool_calls_take_priority_over_finish_reason(monkeypatch, finish_reason):
    """过滤后仍有调用就进入工具节点，参数与完成原因均不在此拦截。"""
    response = model_response(
        "",
        finish_reason=finish_reason,
        tool_calls=[
            {"id": "call", "type": "function", "function": {"name": "read_file", "arguments": "{}"}}
        ],
    )
    harness = _ModelHarness(response)
    monkeypatch.setattr(model_module, "_runtime_context", lambda: harness.runtime_config)
    monkeypatch.setattr(model_module, "_message_context", lambda: harness.runtime_context)
    _patch_model_runtime(monkeypatch, harness)
    result = asyncio.run(model_module._model_node(_state()))
    assert result["next_node"] is ReactRoute.TOOLS
    assert harness.messages[-1]["tool_calls"][0]["id"] == "call"
    assert [included for _, included in harness.saved_responses] == [False, True]
    assert harness.runtime_config.mailbox.ordered() == []


def test_model_phase_tracks_output_channels_and_clears_after_failure(monkeypatch):
    from app.core.events import ModelActivityEvent

    harness = _ModelHarness(
        model_response("答复", reasoning_content="推理"),
        [{"reasoning": True}, {"reasoning": True}, {"text_delta": "答复"}],
    )
    _patch_model_runtime(monkeypatch, harness)
    monkeypatch.setattr(model_module, "_runtime_context", lambda: harness.runtime_config)
    monkeypatch.setattr(model_module, "_message_context", lambda: harness.runtime_context)
    asyncio.run(model_module._model_node(_state()))
    phases = [event.phase for event in harness.events if isinstance(event, ModelActivityEvent)]
    assert phases == ["waiting", "reasoning", "responding", None]
    from app.core.events import AssistantTextDeltaEvent

    assert all(e.part == "text" for e in harness.events if isinstance(e, AssistantTextDeltaEvent))
    assert harness.saved_responses[-1][0].message["replay_state"]["payload"] == {"reasoning_content": "推理"}

    async def fail(_messages, *, tools):
        raise RuntimeError("stream failed")
        yield  # make this an async generator

    harness.events.clear()
    harness.runtime_config.model.stream = fail
    with pytest.raises(RuntimeError, match="stream failed"):
        asyncio.run(model_module._model_node(_state()))
    assert [event.phase for event in harness.events] == ["waiting", None]


@pytest.mark.parametrize(
    "raw,expected",
    [('{"path":"a"}', {"path": "a"}), ('{"path":', {"raw_arguments": '{"path":'})],
)
@pytest.mark.parametrize("cancelled", [False, True])
def test_arguments_survive_model_stream_failure_or_cancellation(
    monkeypatch, raw, expected, cancelled
):
    """真实 model_node finally 在中断时发布原参数（展示用解码），不把草稿变成有效执行输入。"""
    from app.core.events import ToolCallArgumentsEvent
    from app.core.workflow.nodes.node_outcome import RunStopped

    response = model_response(
        tool_calls=[
            {"id": "call", "type": "function", "function": {"name": "read_file", "arguments": raw}}
        ],
        finish_reason=None,
    )
    harness = _ModelHarness(response)
    _patch_model_runtime(monkeypatch, harness)
    monkeypatch.setattr(model_module, "_runtime_context", lambda: harness.runtime_config)
    monkeypatch.setattr(model_module, "_message_context", lambda: harness.runtime_context)
    monkeypatch.setattr(
        model_module.service_depends,
        "get_run_ledger",
        lambda: SimpleNamespace(transition=lambda *a, **kw: None),
    )

    async def interrupted(_messages, **kwargs):
        yield _frame(response, tool_delta=True)
        raise RunStopped() if cancelled else RuntimeError("stream interrupted")

    harness.runtime_config.model.stream = interrupted
    with pytest.raises(RunStopped if cancelled else RuntimeError):
        asyncio.run(model_module._model_node(_state()))
    published = [event for event in harness.events if isinstance(event, ToolCallArgumentsEvent)]
    assert len(published) == 1 and published[0].args == expected
    assert harness.saved_responses[-1][0].message["tool_calls"][0]["function"]["arguments"] == raw
    assert not harness.saved_responses[-1][1]


def _reminding(monkeypatch: Any, harness: _ModelHarness) -> None:
    from app.core.workflow.message_queue.session_message import NoticeBody

    monkeypatch.setattr(model_module, "_runtime_context", lambda: harness.runtime_config)
    monkeypatch.setattr(model_module, "_message_context", lambda: harness.runtime_context)
    _patch_model_runtime(monkeypatch, harness)
    monkeypatch.setattr(
        model_module,
        "finish_reminder",
        lambda _rc, _context: NoticeBody(
            content="still working", notice_kind="finish_reminder", open_items=["session:9"]
        ),
    )


def test_finish_reminder_sends_the_model_back_instead_of_completing(monkeypatch: Any) -> None:
    """委派子会话停下时名下还有派生会话：不落定 Run，提醒进 mailbox、回到 prepare_input 再走一步。"""
    harness = _ModelHarness(model_response(content="我在等孙会话。", finish_reason="stop"))
    _reminding(monkeypatch, harness)

    result = asyncio.run(model_module._model_node(_state(step_limit=5)))

    assert result["next_node"] is ReactRoute.PREPARE_INPUT
    assert harness.completed is False
    # 这条回复照常纳入上下文、照常展示；最终回复改取之后那条。
    assert [included for _, included in harness.saved_responses][-1] is True
    [notice] = harness.runtime_config.mailbox.take_notices()
    assert notice.body.notice_kind == "finish_reminder"


def test_finish_reminder_is_skipped_on_the_last_step(monkeypatch: Any) -> None:
    """步数到顶时不提醒：再走一步会变成「步数用完」的失败，不如照常完成。"""
    harness = _ModelHarness(model_response(content="我在等孙会话。", finish_reason="stop"))
    _reminding(monkeypatch, harness)

    result = asyncio.run(model_module._model_node(_state(step_count=4, step_limit=5)))

    assert result["next_node"] is ReactRoute.END
    assert harness.completed is True
    assert harness.runtime_config.mailbox.ordered() == []
