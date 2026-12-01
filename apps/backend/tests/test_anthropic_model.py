"""AnthropicChatModel：请求体、流事件累计成流帧、用量归一、结束原因、失败归类与模型发现。

用 ``httpx2.MockTransport`` 驱动真实的 SDK client：请求体是 SDK 实际发出的，响应是原始 SSE 文本。
"""

from __future__ import annotations

import json
from typing import Any

import anthropic
import httpx2
import pytest

from app.core.agents.resolved_model import ResolvedModel
from app.core.llm_provider.anthropic import anthropic_model
from app.core.llm_provider.anthropic.anthropic_model import AnthropicChatModel
from app.core.llm_provider.canonical_message import ReplayOrigin, replay_payload
from app.core.llm_provider.model_factory import classify_model_failure
from app.core.tool.schemas.request_tools import RequestTools
from app.models.enums.error_kind import ErrorKind

_TOOLS = RequestTools(
    schemas=(
        {
            "name": "read_file",
            "description": "Read a file.",
            "strict": True,
            "parameters": {
                "type": "object",
                "properties": {"path": {"type": "string"}},
                "required": ["path"],
                "additionalProperties": False,
            },
        },
    ),
    admitted=frozenset({"read_file"}),
)
_MESSAGES = [
    {"role": "system", "content": "You are cosir."},
    {"role": "user", "content": "读一下 a.txt"},
]


_ORIGIN = ReplayOrigin(protocol="anthropic", connection_id="anthropic")


def _native(message: Any) -> Any:
    """响应消息上这个连接的回放状态：Claude 的原生块列表。"""
    return replay_payload(message, _ORIGIN)


def _settings(**overrides: Any) -> ResolvedModel:
    values: dict[str, Any] = {
        "model_config_id": "anthropic/claude-opus-5-5",
        "connection_id": "anthropic",
        "protocol": "anthropic",
        "base_url": "https://api.anthropic.com",
        "api_key": "test-key",
        "model_name": "claude-opus-5-5",
        "context_window_k": 1000,
        "effort_levels": ("low", "medium", "high", "xhigh", "max"),
        "supports_image": True,
        "reasoning_effort": "high",
        "temperature": 0.3,
        "top_p": 0.9,
    }
    return ResolvedModel(**{**values, **overrides})


def _sse(*events: dict[str, Any]) -> bytes:
    return "".join(
        f"event: {event['type']}\ndata: {json.dumps(event, ensure_ascii=False)}\n\n"
        for event in events
    ).encode()


def _start(**usage: int) -> dict[str, Any]:
    return {
        "type": "message_start",
        "message": {
            "id": "msg_1",
            "type": "message",
            "role": "assistant",
            "model": "claude-opus-5-5",
            "content": [],
            "stop_reason": None,
            "stop_sequence": None,
            "usage": {"input_tokens": 7, "output_tokens": 1, **usage},
        },
    }


def _block(
    index: int, block: dict[str, Any], *deltas: dict[str, Any], stop: bool = True
) -> list[dict[str, Any]]:
    events = [{"type": "content_block_start", "index": index, "content_block": block}]
    events += [{"type": "content_block_delta", "index": index, "delta": delta} for delta in deltas]
    if stop:
        events.append({"type": "content_block_stop", "index": index})
    return events


def _end(
    stop_reason: str, *, stop_details: dict[str, Any] | None = None, **usage: Any
) -> list[dict[str, Any]]:
    delta: dict[str, Any] = {"stop_reason": stop_reason, "stop_sequence": None}
    if stop_details is not None:
        delta["stop_details"] = stop_details
    return [
        {"type": "message_delta", "delta": delta, "usage": {"output_tokens": 40, **usage}},
        {"type": "message_stop"},
    ]


class _Api:
    """假的 Anthropic 接口：记录请求，按脚本回 SSE 或错误。"""

    def __init__(self, monkeypatch: pytest.MonkeyPatch) -> None:
        self.requests: list[httpx2.Request] = []
        self.responses: list[httpx2.Response] = []
        monkeypatch.setattr(
            anthropic_model,
            "build_proxy_async_client2",
            lambda _url, **kwargs: httpx2.AsyncClient(
                transport=httpx2.MockTransport(self._handle), **kwargs
            ),
        )

    def _handle(self, request: httpx2.Request) -> httpx2.Response:
        self.requests.append(request)
        return self.responses.pop(0)

    def stream(self, *events: dict[str, Any]) -> None:
        self.responses.append(
            httpx2.Response(
                200, headers={"content-type": "text/event-stream"}, content=_sse(*events)
            )
        )

    def fail(self, status: int, error_type: str, message: str) -> None:
        self.responses.append(
            httpx2.Response(
                status, json={"type": "error", "error": {"type": error_type, "message": message}}
            )
        )

    def body(self, index: int = 0) -> dict[str, Any]:
        return json.loads(self.requests[index].content)


@pytest.fixture
def api(monkeypatch: pytest.MonkeyPatch) -> _Api:
    return _Api(monkeypatch)


async def _collect(model: AnthropicChatModel, messages=_MESSAGES, tools=_TOOLS) -> list[Any]:
    try:
        return [frame async for frame in model.stream(messages, tools=tools)]
    finally:
        await model.close()


@pytest.mark.asyncio
async def test_stream_accumulates_thinking_text_and_tool_calls_into_frames(api: _Api) -> None:
    api.stream(
        _start(cache_creation_input_tokens=100, cache_read_input_tokens=2000),
        *_block(
            0,
            {"type": "thinking", "thinking": "", "signature": ""},
            {"type": "thinking_delta", "thinking": "先读"},
            {"type": "thinking_delta", "thinking": "文件"},
            {"type": "signature_delta", "signature": "sig=="},
        ),
        *_block(
            1,
            {"type": "text", "text": ""},
            {"type": "text_delta", "text": "我来"},
            {"type": "text_delta", "text": "读。"},
        ),
        *_block(
            2,
            {"type": "tool_use", "id": "toolu_1", "name": "read_file", "input": {}},
            {"type": "input_json_delta", "partial_json": '{"path": '},
            {"type": "input_json_delta", "partial_json": '"a.txt"}'},
        ),
        *_end("tool_use", output_tokens_details={"thinking_tokens": 12}),
    )

    frames = await _collect(AnthropicChatModel.build(_settings()))

    # 思考块里的文字是进度说明（推理原文不回传），并进正文作为旁白，与后面的文本之间空一行。
    assert "".join(frame.text_delta for frame in frames) == "先读文件\n\n我来读。"
    assert any(frame.reasoning for frame in frames) and any(frame.tool_delta for frame in frames)
    final = frames[-1].response
    assert (final.completion_id, final.model, final.stop, final.stop_reason) == (
        "msg_1",
        "claude-opus-5-5",
        "tool_use",
        "tool_use",
    )
    assert final.message["content"] == "先读文件\n\n我来读。"
    assert final.message["tool_calls"] == [
        {
            "id": "toolu_1",
            "type": "function",
            "function": {"name": "read_file", "arguments": '{"path": "a.txt"}'},
        }
    ]
    # 原生块原样保存：思考块带签名，调用块的 input 是解析后的对象。
    assert _native(final.message) == [
        {"type": "thinking", "thinking": "先读文件", "signature": "sig=="},
        {"type": "text", "text": "我来读。"},
        {"type": "tool_use", "id": "toolu_1", "name": "read_file", "input": {"path": "a.txt"}},
    ]
    # 每帧的正文增量拼起来始终等于那一帧的累计正文（实时与落库同源），前面的帧不被后面的增量改写。
    shown = ""
    for frame in frames:
        shown += frame.text_delta
        assert shown == frame.response.message["content"]
    assert next(frame.response.message["content"] for frame in frames if frame.text_delta) == "先读"


@pytest.mark.asyncio
async def test_usage_adds_cached_input_back_and_takes_the_final_cumulative_output(
    api: _Api,
) -> None:
    """Anthropic 的 input_tokens 只是没走缓存的余量；输出以最后一个 message_delta 的累计值为准。"""
    api.stream(
        _start(cache_creation_input_tokens=100, cache_read_input_tokens=2000),
        *_block(0, {"type": "text", "text": ""}, {"type": "text_delta", "text": "好"}),
        *_end("end_turn", output_tokens_details={"thinking_tokens": 12}),
    )

    frames = await _collect(AnthropicChatModel.build(_settings()))

    assert frames[0].response.usage.output_tokens == 1
    assert frames[-1].response.usage.model_dump() == {
        "input_tokens": 2107,
        "output_tokens": 40,
        "total_tokens": 2147,
        "cache_hit_tokens": 2000,
        "cache_write_tokens": 100,
        "cache_miss_tokens": 107,
        "reasoning_tokens": 12,
    }


@pytest.mark.asyncio
async def test_request_carries_adaptive_thinking_effort_caching_and_no_sampling(api: _Api) -> None:
    api.stream(
        _start(),
        *_block(0, {"type": "text", "text": ""}, {"type": "text_delta", "text": "好"}),
        *_end("end_turn"),
    )

    await _collect(AnthropicChatModel.build(_settings(max_tokens=None)))

    body = api.body()
    assert body["model"] == "claude-opus-5-5" and body["stream"] is True
    assert body["max_tokens"] == 64000
    assert body["thinking"] == {
        "type": "adaptive",
        "display": "updates",
        "block_binding": {"prefix_mismatch_behavior": "drop_block"},
    }
    assert body["output_config"] == {"effort": "high"}
    assert body["cache_control"] == {"type": "ephemeral"}
    assert body["system"] == [
        {"type": "text", "text": "You are cosir.", "cache_control": {"type": "ephemeral"}}
    ]
    assert body["tools"] == [
        {
            "name": "read_file",
            "description": "Read a file.",
            "input_schema": _TOOLS.schemas[0]["parameters"],
            "strict": True,
        }
    ]
    # 采样参数在 Claude 5.x 上会 400：Agent 偏好里即使有也不发。
    assert not {"temperature", "top_p", "tool_choice"} & body.keys()
    betas = api.requests[0].headers["anthropic-beta"]
    assert "thinking-binding-controls-2026-08-01" in betas and "inline-tools-2026-09-15" in betas
    assert "thinking-display-updates-2026-08-18" in betas


@pytest.mark.asyncio
async def test_model_without_effort_levels_and_without_tools_sends_neither(api: _Api) -> None:
    api.stream(
        _start(),
        *_block(0, {"type": "text", "text": ""}, {"type": "text_delta", "text": "好"}),
        *_end("end_turn"),
    )

    await _collect(
        AnthropicChatModel.build(_settings(reasoning_effort=None, max_tokens=2048)),
        tools=RequestTools(schemas=(), admitted=frozenset()),
    )

    body = api.body()
    assert "output_config" not in body and "tools" not in body
    assert body["max_tokens"] == 2048


@pytest.mark.asyncio
async def test_truncated_tool_call_keeps_the_partial_argument_string(api: _Api) -> None:
    """输出到上限时调用块没有收尾：规范消息保存半截参数串交执行层判定，原生块的 input 留空对象。"""
    api.stream(
        _start(),
        *_block(
            0,
            {"type": "tool_use", "id": "toolu_1", "name": "read_file", "input": {}},
            {"type": "input_json_delta", "partial_json": '{"path": "a'},
            stop=False,
        ),
        *_end("max_tokens"),
    )

    final = (await _collect(AnthropicChatModel.build(_settings())))[-1].response

    assert final.stop == "truncated" and final.stop_reason == "max_tokens"
    assert final.message["tool_calls"][0]["function"]["arguments"] == '{"path": "a'
    assert _native(final.message)[0]["input"] == {}


@pytest.mark.asyncio
async def test_tool_without_arguments_gets_an_empty_object_and_empty_text_blocks_are_dropped(
    api: _Api,
) -> None:
    api.stream(
        _start(),
        *_block(0, {"type": "text", "text": ""}),
        *_block(1, {"type": "tool_use", "id": "toolu_1", "name": "terminal_list", "input": {}}),
        *_end("tool_use"),
    )

    final = (await _collect(AnthropicChatModel.build(_settings())))[-1].response

    assert final.message["tool_calls"][0]["function"] == {
        "name": "terminal_list",
        "arguments": "{}",
    }
    assert _native(final.message) == [
        {"type": "tool_use", "id": "toolu_1", "name": "terminal_list", "input": {}}
    ]
    assert final.message["content"] == ""


@pytest.mark.parametrize(
    ("stop_reason", "expected"),
    [
        ("end_turn", "end"),
        ("stop_sequence", "end"),
        ("tool_use", "tool_use"),
        ("max_tokens", "truncated"),
        ("refusal", "refusal"),
        ("model_context_window_exceeded", "context_full"),
        ("pause_turn", "truncated"),
    ],
)
@pytest.mark.asyncio
async def test_stop_reasons_are_normalized(api: _Api, stop_reason: str, expected: str) -> None:
    api.stream(
        _start(),
        *_block(0, {"type": "text", "text": ""}, {"type": "text_delta", "text": "x"}),
        *_end(stop_reason),
    )

    final = (await _collect(AnthropicChatModel.build(_settings())))[-1].response

    assert (final.stop, final.stop_reason) == (expected, stop_reason)


@pytest.mark.asyncio
async def test_refusal_carries_the_vendor_explanation(api: _Api) -> None:
    api.stream(
        _start(),
        *_end(
            "refusal",
            stop_details={
                "type": "refusal",
                "category": "reasoning_extraction",
                "explanation": "blocked by policy",
            },
        ),
    )

    final = (await _collect(AnthropicChatModel.build(_settings())))[-1].response

    assert (final.stop, final.stop_detail) == ("refusal", "blocked by policy")
    assert final.message["content"] == "" and "tool_calls" not in final.message


@pytest.mark.asyncio
async def test_stream_cut_before_the_stop_event_has_no_stop_kind(api: _Api) -> None:
    api.stream(
        _start(),
        *_block(
            0, {"type": "text", "text": ""}, {"type": "text_delta", "text": "半句"}, stop=False
        ),
    )

    final = (await _collect(AnthropicChatModel.build(_settings())))[-1].response

    assert final.stop is None and final.message["content"] == "半句"


@pytest.mark.asyncio
async def test_complete_json_forbids_tools_and_caches_before_the_instruction(api: _Api) -> None:
    api.stream(
        _start(),
        *_block(0, {"type": "text", "text": ""}, {"type": "text_delta", "text": '{"title": "t"}'}),
        *_end("end_turn"),
    )
    model = AnthropicChatModel.build(_settings())
    messages = [*_MESSAGES, {"role": "user", "content": "Return only JSON."}]

    response = await model.complete_json(messages, tools=_TOOLS)
    await model.close()

    body = api.body()
    assert response.message["content"] == '{"title": "t"}'
    assert body["tool_choice"] == {"type": "none"}
    # 支线不用顶层自动缓存（它会把只用一次的指令也写进缓存），断点显式放在指令之前。
    assert "cache_control" not in body
    assert body["messages"] == [
        {
            "role": "user",
            "content": [
                {"type": "text", "text": "读一下 a.txt", "cache_control": {"type": "ephemeral"}}
            ],
        },
        {"role": "user", "content": [{"type": "text", "text": "Return only JSON."}]},
    ]


@pytest.mark.asyncio
async def test_dropped_thinking_blocks_are_logged_as_errors_unless_the_model_changed(
    api: _Api, caplog
) -> None:
    def start_with(reason: str) -> dict[str, Any]:
        event = _start()
        event["message"]["input_transformations"] = [
            {"type": "thinking_dropped", "path": "messages.3.content.0", "reason": reason}
        ]
        return event

    for reason in ("prefix_binding_mismatch", "model_binding_mismatch"):
        api.stream(
            start_with(reason),
            *_block(0, {"type": "text", "text": ""}, {"type": "text_delta", "text": "x"}),
            *_end("end_turn"),
        )

    with caplog.at_level("INFO"):
        await _collect(AnthropicChatModel.build(_settings()))
        await _collect(AnthropicChatModel.build(_settings()))

    records = [
        record for record in caplog.records if record.getMessage() == "anthropic_input_transformed"
    ]
    assert [record.levelname for record in records] == ["ERROR", "INFO"]


@pytest.mark.parametrize(
    ("status", "error_type", "message", "expected"),
    [
        (401, "authentication_error", "invalid x-api-key", ErrorKind.MODEL_AUTH_FAILED),
        (403, "permission_error", "no access", ErrorKind.MODEL_AUTH_FAILED),
        (402, "billing_error", "credit balance too low", ErrorKind.MODEL_INSUFFICIENT_QUOTA),
        (404, "not_found_error", "model: nope", ErrorKind.MODEL_NOT_FOUND),
        (413, "request_too_large", "too large", ErrorKind.MODEL_CONTEXT_WINDOW_EXCEEDED),
        (429, "rate_limit_error", "slow down", ErrorKind.MODEL_RATE_LIMITED),
        (
            400,
            "invalid_request_error",
            "temperature is not supported",
            ErrorKind.MODEL_INVALID_REQUEST,
        ),
        (
            400,
            "invalid_request_error",
            "prompt is too long: 9 tokens > 8 maximum",
            ErrorKind.MODEL_CONTEXT_WINDOW_EXCEEDED,
        ),
        (500, "api_error", "internal", ErrorKind.MODEL_SERVICE_ERROR),
        (529, "overloaded_error", "overloaded", ErrorKind.MODEL_SERVICE_ERROR),
        (418, "teapot", "?", ErrorKind.MODEL_UNKNOWN),
    ],
)
@pytest.mark.asyncio
async def test_api_errors_are_classified_by_type_then_status(
    api: _Api, monkeypatch, status: int, error_type: str, message: str, expected: ErrorKind
) -> None:
    monkeypatch.setattr(anthropic_model.Constant.LLM, "MAX_RETRIES", 0)
    api.fail(status, error_type, message)

    with pytest.raises(anthropic.APIStatusError) as raised:
        await _collect(AnthropicChatModel.build(_settings()))

    assert AnthropicChatModel.classify_failure(raised.value) is expected
    assert classify_model_failure(raised.value) is expected


def test_transport_credential_and_foreign_errors_are_classified() -> None:
    request = httpx2.Request("POST", "https://api.anthropic.com/v1/messages")

    assert (
        AnthropicChatModel.classify_failure(anthropic.APITimeoutError(request))
        is ErrorKind.MODEL_TIMEOUT
    )
    assert (
        AnthropicChatModel.classify_failure(anthropic.APIConnectionError(request=request))
        is ErrorKind.MODEL_NETWORK_ERROR
    )
    assert AnthropicChatModel.classify_failure(ValueError("not mine")) is None


@pytest.mark.asyncio
async def test_error_event_inside_the_stream_is_classified_by_its_type(api: _Api) -> None:
    api.stream(
        _start(), {"type": "error", "error": {"type": "overloaded_error", "message": "Overloaded"}}
    )

    with pytest.raises(anthropic.APIError) as raised:
        await _collect(AnthropicChatModel.build(_settings()))

    assert AnthropicChatModel.classify_failure(raised.value) is ErrorKind.MODEL_SERVICE_ERROR


def _model_info(
    model_id: str,
    *,
    adaptive: bool = True,
    lifecycle: str = "active",
    levels=("low", "high"),
    image: bool = True,
    window: int = 1_000_000,
) -> dict[str, Any]:
    supported = {"supported": True}
    return {
        "id": model_id,
        "type": "model",
        "display_name": model_id.title(),
        "created_at": "2026-01-01T00:00:00Z",
        "lifecycle": lifecycle,
        "max_input_tokens": window,
        "max_tokens": 128000,
        "capabilities": {
            "image_input": {"supported": image},
            "effort": {"supported": bool(levels), **{level: supported for level in levels}},
            "thinking": {
                "supported": True,
                "types": {
                    "adaptive": {"supported": adaptive},
                    "enabled": {"supported": not adaptive},
                },
            },
        },
    }


@pytest.mark.asyncio
async def test_discover_reads_capabilities_and_lists_only_usable_models(api: _Api) -> None:
    """能力来自接口；明确不支持自适应思考或已下线的模型本实现用不了，不列出。兼容地址不报能力的模型照样
    列出、能力留空，由用户声明——否则兼容地址一个模型也列不出来。"""
    api.responses.append(
        httpx2.Response(
            200,
            json={
                "data": [
                    _model_info(
                        "claude-opus-5-5", levels=("max", "low", "medium", "high", "xhigh")
                    ),
                    _model_info(
                        "claude-sonnet-4-6",
                        levels=("low", "medium", "high", "max"),
                        image=False,
                        window=200_000,
                    ),
                    _model_info("claude-haiku-4-5", adaptive=False, levels=()),
                    _model_info("claude-old", lifecycle="retired"),
                    {
                        "id": "glm-5",
                        "type": "model",
                        "display_name": "GLM-5",
                        "created_at": "2026-01-01T00:00:00Z",
                    },
                ],
                "has_more": False,
                "first_id": "claude-opus-5-5",
                "last_id": "claude-old",
            },
        )
    )

    models = await AnthropicChatModel.discover(
        base_url="https://api.anthropic.com", api_key="test-key"
    )

    assert [
        (m.model_name, m.display_name, m.context_window_k, m.supports_image, m.effort_levels)
        for m in models
    ] == [
        (
            "claude-opus-5-5",
            "Claude-Opus-5-5",
            1000,
            True,
            ("low", "medium", "high", "xhigh", "max"),
        ),
        ("claude-sonnet-4-6", "Claude-Sonnet-4-6", 200, False, ("low", "medium", "high", "max")),
        ("glm-5", "GLM-5", None, None, None),
    ]
    assert api.requests[0].url.path == "/v1/models"
    assert api.requests[0].headers["authorization"] == "Bearer test-key"


@pytest.mark.asyncio
async def test_progress_updates_between_tool_calls_become_narration_and_reasoning_stays_silent(
    api: _Api,
) -> None:
    """有文字的思考块是工具调用之间的进度说明：作为正文流给用户；没有文字的是推理，只切到「思考中」。"""
    api.stream(
        _start(),
        *_block(
            0,
            {"type": "thinking", "thinking": "", "signature": ""},
            {"type": "signature_delta", "signature": "s0"},
        ),
        *_block(
            1,
            {"type": "thinking", "thinking": "", "signature": ""},
            {"type": "thinking_delta", "thinking": "配置读完了，"},
            {"type": "thinking_delta", "thinking": "接下来跑测试。"},
            {"type": "signature_delta", "signature": "s1"},
        ),
        *_block(
            2,
            {"type": "tool_use", "id": "toolu_1", "name": "read_file", "input": {}},
            {"type": "input_json_delta", "partial_json": '{"path": "a"}'},
        ),
        *_end("tool_use"),
    )

    frames = await _collect(AnthropicChatModel.build(_settings()))

    final = frames[-1].response
    assert final.message["content"] == "配置读完了，接下来跑测试。"
    assert [frame.text_delta for frame in frames if frame.text_delta] == [
        "配置读完了，",
        "接下来跑测试。",
    ]
    # 思考块开始与签名到达算在思考；进度说明的文字不算。
    assert [frame.reasoning for frame in frames[1:4]] == [True, True, False]
    assert not any(frame.reasoning and frame.text_delta for frame in frames)
    # 原生块原样保存（含没有文字的推理块），回放靠它。
    assert [block.get("signature") for block in _native(final.message)[:2]] == [
        "s0",
        "s1",
    ]


@pytest.mark.asyncio
async def test_tool_call_cut_off_by_the_output_limit_still_closes_its_block(api: _Api) -> None:
    """输出到上限时调用块照样收尾，参数只有半截：不能在这里解析失败，原始串交执行层判定。"""
    api.stream(
        _start(),
        *_block(
            0,
            {"type": "tool_use", "id": "toolu_1", "name": "read_file", "input": {}},
            {"type": "input_json_delta", "partial_json": '{"path": "a'},
        ),
        *_end("max_tokens"),
    )

    final = (await _collect(AnthropicChatModel.build(_settings())))[-1].response

    assert final.stop == "truncated"
    assert final.message["tool_calls"][0]["function"]["arguments"] == '{"path": "a'
    assert _native(final.message)[0]["input"] == {}


@pytest.mark.asyncio
async def test_whitespace_only_text_and_unsigned_thinking_are_not_kept_for_replay(
    api: _Api,
) -> None:
    """只有空白的文本块、被截在中途没有签名的思考块，回放都会被拒：不进原生块。"""
    api.stream(
        _start(),
        *_block(0, {"type": "text", "text": ""}, {"type": "text_delta", "text": "\n\n"}),
        *_block(1, {"type": "text", "text": ""}, {"type": "text_delta", "text": "结论"}),
        *_block(
            2,
            {"type": "thinking", "thinking": "", "signature": ""},
            {"type": "thinking_delta", "thinking": "还没说完"},
            stop=False,
        ),
        *_end("max_tokens"),
    )

    frames = await _collect(AnthropicChatModel.build(_settings()))

    final = frames[-1].response
    assert _native(final.message) == [{"type": "text", "text": "结论"}]
    # 已经流给用户的文字仍在正文里，实时与落库一致。
    assert final.message["content"] == "结论\n\n还没说完"
    assert "".join(frame.text_delta for frame in frames) == final.message["content"]


@pytest.mark.asyncio
async def test_complete_json_returns_only_the_json_text(api: _Api) -> None:
    """支线要的是 JSON：进度说明不算正文，模型包上的代码围栏去掉。"""
    api.stream(
        _start(),
        *_block(
            0,
            {"type": "thinking", "thinking": "", "signature": ""},
            {"type": "thinking_delta", "thinking": "起个标题"},
            {"type": "signature_delta", "signature": "s"},
        ),
        *_block(
            1,
            {"type": "text", "text": ""},
            {"type": "text_delta", "text": '```json\n{"title": "t"}\n```'},
        ),
        *_end("end_turn"),
    )
    model = AnthropicChatModel.build(_settings())

    response = await model.complete_json(
        [*_MESSAGES, {"role": "user", "content": "JSON"}], tools=_TOOLS
    )
    await model.close()

    assert response.message["content"] == '{"title": "t"}'


@pytest.mark.asyncio
async def test_requests_use_only_the_connection_key_and_address_never_the_environment(
    api: _Api, monkeypatch
) -> None:
    """地址与 Key 只用连接里的：SDK 默认会改读 ANTHROPIC_BASE_URL 与 ANTHROPIC_API_KEY，后端又继承了
    用户登录 shell 的环境，请求不能发到或带着界面上没写的东西。"""
    monkeypatch.setenv("ANTHROPIC_BASE_URL", "https://gateway.example")
    monkeypatch.setenv("ANTHROPIC_API_KEY", "from-env")
    api.responses.append(
        httpx2.Response(
            200, json={"data": [], "has_more": False, "first_id": None, "last_id": None}
        )
    )

    await AnthropicChatModel.discover(base_url="https://compat.example", api_key="user-key")

    assert api.requests[0].url.host == "compat.example"
    assert api.requests[0].headers["authorization"] == "Bearer user-key"


def test_low_balance_and_account_switch_are_recognised() -> None:
    response = httpx2.Response(
        400, request=httpx2.Request("POST", "https://api.anthropic.com/v1/messages")
    )
    low_balance = anthropic.BadRequestError(
        "Your credit balance is too low to access the Anthropic API.",
        response=response,
        body={
            "type": "error",
            "error": {"type": "invalid_request_error", "message": "credit balance is too low"},
        },
    )

    assert AnthropicChatModel.classify_failure(low_balance) is ErrorKind.MODEL_INSUFFICIENT_QUOTA
    assert "organization_binding_mismatch" in anthropic_model._EXPECTED_DROPS
