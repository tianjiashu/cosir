"""真实 SDK + 本机 HTTP mock 覆盖 OpenAI 协议实现：流帧、归一响应、用量、请求体与失败归类。"""

import json
from typing import Any

import httpx
import pytest
from openai import AsyncOpenAI

from app.core.agents.resolved_model import ResolvedModel
from app.core.llm_provider.base.model_response import ModelResponse
from app.core.llm_provider.base.model_usage import ModelUsage
from app.core.llm_provider.canonical_message import ReplayOrigin, validate_message
from app.core.llm_provider.model_failure import extract_model_response_message
from app.core.llm_provider.openai.openai_messages import assistant_message
from app.core.llm_provider.openai.openai_model import OpenAIChatModel
from app.core.workflow.execution_state.run_usage_stats import RunUsageStats
from app.models.enums.error_kind import ErrorKind
from tests.model_fixtures import (
    NO_TOOLS,
    OPENAI_ORIGIN,
    model_response,
    request_tools,
    sdk_completion,
    stream_frames,
)


def _model(handler: Any) -> OpenAIChatModel:
    """走真实 SDK 的模型，网络换成 MockTransport；关掉重试，一次请求对应一次 handler。"""
    return OpenAIChatModel(
        AsyncOpenAI(
            api_key="test",
            max_retries=0,
            http_client=httpx.AsyncClient(transport=httpx.MockTransport(handler)),
        ),
        {"model": "test"},
        OPENAI_ORIGIN,
    )


def _sse(chunks: list[dict[str, Any]]) -> httpx.Response:
    return httpx.Response(
        200,
        headers={"content-type": "text/event-stream"},
        content="".join("data: " + json.dumps(chunk) + "\n\n" for chunk in chunks)
        + "data: [DONE]\n\n",
    )


def _chunk(choices: list[dict[str, Any]], **extra: Any) -> dict[str, Any]:
    return {
        "id": "r1",
        "object": "chat.completion.chunk",
        "created": 1,
        "model": "test",
        "choices": choices,
        **extra,
    }


def _settings(model_name: str, **preferences: Any) -> ResolvedModel:
    return ResolvedModel(
        model_config_id=f"test/{model_name}",
        connection_id="test",
        protocol="openai",
        base_url="https://example.test/v1",
        api_key="sk-test",
        model_name=model_name,
        context_window_k=64,
        effort_levels=("low", "high"),
        supports_image=False,
        **preferences,
    )


@pytest.mark.parametrize(
    ("model_name", "extra_body"),
    [
        ("deepseek-chat", {"thinking": {"type": "enabled"}}),
        ("GLM-5", {"thinking": {"type": "enabled", "clear_thinking": False}}),
        ("MiniMax-M2", {"thinking": {"type": "enabled"}, "reasoning_split": True}),
    ],
)
def test_build_adapts_vendor_parameters_in_one_place(model_name: str, extra_body: dict) -> None:
    """厂商参数只在 ``build`` 适配；没有指定的偏好不进请求。"""
    parameters = OpenAIChatModel.build(_settings(model_name)).parameters

    assert parameters["model"] == model_name
    assert parameters["extra_body"] == extra_body
    assert not {"temperature", "top_p", "max_completion_tokens"} & parameters.keys()


def test_build_carries_chosen_preferences_and_the_connection() -> None:
    model = OpenAIChatModel.build(
        _settings(
            "deepseek-chat", temperature=0.3, top_p=0.9, max_tokens=512, reasoning_effort="high"
        )
    )

    assert model.parameters["temperature"] == 0.3
    assert model.parameters["top_p"] == 0.9
    assert model.parameters["max_completion_tokens"] == 512
    assert model.parameters["extra_body"]["reasoning_effort"] == "high"
    assert str(model.client.base_url) == "https://example.test/v1/"
    assert model.client.api_key == "sk-test"


def test_assistant_message_drops_only_incomplete_identities() -> None:
    """只丢缺 id 的残片；不认识的工具名保留，交给准入门禁给出错误观察。"""

    completed = sdk_completion(
        content="说明",
        tool_calls=[
            {"id": "ok", "type": "function", "function": {"name": "read_file", "arguments": "{}"}},
            {"id": "", "type": "function", "function": {"name": "read_file", "arguments": "{}"}},
            {
                "id": "ghost",
                "type": "function",
                "function": {"name": "ghost_tool", "arguments": "{}"},
            },
        ],
    )

    message = assistant_message(completed.choices[0].message)

    assert [call["id"] for call in message["tool_calls"]] == ["ok", "ghost"]


@pytest.mark.asyncio
async def test_complete_json_preserves_tool_prefix_without_changing_stream_requests():
    """真实 SDK 请求同时验证工具前缀、非流式响应的归一与一次性生成参数的隔离。"""
    requests = []
    completion = {
        "id": "result-1",
        "object": "chat.completion",
        "created": 1,
        "model": "test",
        "choices": [
            {
                "index": 0,
                "finish_reason": "length",
                "message": {"role": "assistant", "content": '{"partial":'},
            }
        ],
        "usage": {"prompt_tokens": 10, "completion_tokens": 2, "total_tokens": 12},
    }

    def handler(request):
        body = json.loads(request.content)
        requests.append(body)
        if not body["stream"]:
            return httpx.Response(200, json=completion)
        return _sse(
            [
                _chunk(
                    [
                        {
                            "index": 0,
                            "finish_reason": "stop",
                            "delta": {"role": "assistant", "content": "done"},
                        }
                    ]
                )
            ]
        )

    schemas = [{"name": "read_file"}, {"name": "write_file"}]
    tools = request_tools(*schemas)
    model = _model(handler)
    messages = [{"role": "user", "content": "go"}]
    try:
        assert [frame async for frame in model.stream(messages, tools=tools)]
        response = await model.complete_json(messages, tools=tools)
        assert [frame async for frame in model.stream(messages, tools=tools)]
        assert [frame async for frame in model.stream(messages, tools=request_tools(schemas[0]))]
        assert response == ModelResponse(
            message={"role": "assistant", "content": '{"partial":', "refusal": None},
            completion_id="result-1",
            model="test",
            stop="truncated",
            stop_reason="length",
            usage=ModelUsage(input_tokens=10, output_tokens=2, total_tokens=12),
        )
        expected_tools = [{"type": "function", "function": schema} for schema in schemas]
        assert all(request["tools"] == expected_tools for request in requests[:3])
        # 工具集按请求传入：下一次请求可以带不同的工具，模型对象不留旧定义。
        assert requests[3]["tools"] == expected_tools[:1]
        assert all(request["messages"] == messages for request in requests)
        assert requests[0] == requests[2]
        assert requests[0]["stream"] is True
        assert requests[0]["stream_options"] == {"include_usage": True}
        assert requests[0]["parallel_tool_calls"] is True
        assert "tool_choice" not in requests[0]
        assert "response_format" not in requests[0]
        assert requests[1]["stream"] is False
        assert requests[1]["tool_choice"] == "none"
        assert requests[1]["response_format"] == {"type": "json_object"}
        assert "stream_options" not in requests[1]
    finally:
        await model.close()


@pytest.mark.asyncio
async def test_requests_without_tools_carry_no_tool_fields():
    """没有工具时整段不带：部分厂商拒绝空 ``tools``、孤立的 ``parallel_tool_calls`` 或 ``tool_choice``。"""
    requests = []

    def handler(request):
        body = json.loads(request.content)
        requests.append(body)
        if body["stream"]:
            return _sse(
                [_chunk([{"index": 0, "finish_reason": "stop", "delta": {"content": "x"}}])]
            )
        return httpx.Response(200, json=sdk_completion("{}").model_dump(mode="json"))

    model = _model(handler)
    try:
        assert [frame async for frame in model.stream([], tools=NO_TOOLS)]
        await model.complete_json([], tools=NO_TOOLS)
    finally:
        await model.close()
    for body in requests:
        assert not {"tools", "parallel_tool_calls", "tool_choice"} & body.keys()


@pytest.mark.asyncio
async def test_stream_frames_carry_channels_cumulative_response_usage_and_request() -> None:
    requests = []
    raw = [
        {
            "delta": {
                "reasoning_content": "先想",
                "content": "说明",
                "tool_calls": [
                    {
                        "index": 0,
                        "id": "c1",
                        "type": "function",
                        "function": {"name": "read_file", "arguments": '{"path":'},
                    }
                ],
            },
            "finish_reason": None,
        },
        {
            "delta": {
                "reasoning_content": "再做",
                "tool_calls": [{"index": 0, "function": {"arguments": '"a"}'}}],
            },
            "finish_reason": "tool_calls",
        },
    ]
    chunks = [_chunk([{"index": 0, **c}]) for c in raw]
    chunks.append(
        _chunk(
            [],
            usage={
                "prompt_tokens": 10,
                "completion_tokens": 3,
                "total_tokens": 13,
                "prompt_tokens_details": {"cached_tokens": 4},
                "completion_tokens_details": {"reasoning_tokens": 2},
            },
        )
    )

    def handler(request):
        requests.append(json.loads(request.content))
        return _sse(chunks)

    schema = {
        "name": "read_file",
        "description": "read",
        "parameters": {
            "type": "object",
            "properties": {"path": {"type": "string"}},
            "required": ["path"],
        },
    }
    tools = request_tools(schema)
    model = _model(handler)
    frames = [
        frame async for frame in model.stream([{"role": "user", "content": "go"}], tools=tools)
    ]
    result = frames[-1].response
    second = [
        frame
        async for frame in model.stream(
            [
                {"role": "user", "content": "go"},
                result.message,
                {
                    "role": "tool",
                    "content": "read",
                    "tool_call_id": result.message["tool_calls"][0]["id"],
                },
            ],
            tools=tools,
        )
    ][-1].response
    await model.close()

    # 每一片一帧；通道信号只说这一片带来了什么，推理只给存在性。
    assert [(f.text_delta, f.reasoning, f.tool_delta) for f in frames] == [
        ("说明", True, True),
        ("", True, True),
        ("", False, False),
    ]
    # 累计消息每帧都是新对象：早先的帧不会被后续分片改写。
    assert frames[0].response.message["tool_calls"][0]["function"]["arguments"] == '{"path":'
    assert frames[0].response.message["tool_calls"][0]["id"] == "c1"
    assert len({id(frame.response.message) for frame in frames}) == len(frames)
    # 完成原因在它到达的那一片就归一；用量只在最后一片。
    assert [(f.response.stop, f.response.stop_reason) for f in frames] == [
        (None, None),
        ("tool_use", "tool_calls"),
        ("tool_use", "tool_calls"),
    ]
    assert [f.response.usage for f in frames[:2]] == [None, None]
    assert result.message == {
        "role": "assistant",
        "content": "说明",
        "refusal": None,
        "tool_calls": [
            {
                "id": "c1",
                "type": "function",
                "function": {"name": "read_file", "arguments": '{"path":"a"}'},
            }
        ],
        "replay_state": {
            "origin": {"protocol": "openai", "connection_id": "test"},
            "payload": {"reasoning_content": "先想再做"},
        },
    }
    assert (result.completion_id, result.model) == ("r1", "test")
    assert result.usage == ModelUsage(
        input_tokens=10,
        output_tokens=3,
        total_tokens=13,
        cache_hit_tokens=4,
        cache_miss_tokens=6,
        reasoning_tokens=2,
    )
    # 规范消息可以回放给模型：不带 SDK 的解析字段与分片下标；同一个连接留下的推理原样并回消息。
    assert second.message["tool_calls"][0]["id"] == "c1"
    replayed = {key: value for key, value in result.message.items() if key != "replay_state"}
    assert requests[1]["messages"][1] == {**replayed, "reasoning_content": "先想再做"}
    assert requests[1]["messages"][-1]["tool_call_id"] == "c1"
    assert requests[0]["messages"] == [{"role": "user", "content": "go"}]
    assert requests[0]["tools"] == [{"type": "function", "function": schema}]
    assert requests[1]["tools"] == requests[0]["tools"]
    assert "response_format" not in requests[0]
    assert model.client.is_closed()


def test_tool_message_uses_sdk_storage_format():
    message = {"role": "tool", "content": "result", "tool_call_id": "call"}
    assert validate_message(json.loads(json.dumps(message))) == message


def test_aggregation_preserves_incomplete_arguments_without_executing():
    final = list(
        stream_frames(
            [
                {
                    "tool_calls": [
                        {
                            "index": 0,
                            "id": "c",
                            "type": "function",
                            "function": {"name": "write", "arguments": '{"path":'},
                        }
                    ]
                }
            ],
            finish_reason="length",
        )
    )[-1].response
    assert final.message["tool_calls"][0]["function"]["arguments"] == '{"path":'
    assert (final.stop, final.stop_reason) == ("truncated", "length")


def test_reasoning_signal_follows_what_the_chunk_carries():
    """「在思考」只看这一片是否真的发来了推理增量，与模型怎么配置无关；空串与缺失都不算。"""
    frames = list(
        stream_frames(
            [
                {"reasoning_content": "先想"},
                {"reasoning_content": ""},
                {"reasoning_content": None, "content": "答"},
                {"content": "案"},
            ]
        )
    )

    assert [frame.reasoning for frame in frames] == [True, False, False, False, False]
    assert [frame.text_delta for frame in frames] == ["", "", "答", "案", ""]
    # 推理原文只在累计消息的回放状态里（只回传给同一个连接），流帧的通道信号不带原文。
    assert frames[-1].response.message["replay_state"]["payload"] == {"reasoning_content": "先想"}


@pytest.mark.parametrize(
    ("finish_reason", "stop"),
    [
        ("stop", "end"),
        ("end_turn", "end"),
        ("eos", "end"),
        ("tool_calls", "tool_use"),
        ("function_call", "tool_use"),
        ("length", "truncated"),
        ("content_filter", "refusal"),
        # 不认识的原因当作「没有正常收尾」，不误判成最终回复。
        ("provider_custom", "truncated"),
        # 流被截断、没拿到原因。
        (None, None),
    ],
)
def test_finish_reason_is_normalized_and_vendor_value_kept(finish_reason, stop):
    """厂商完成原因归到 ``StopKind``，原值留在 ``stop_reason`` 供排查；流式与非流式同一张表。"""
    streamed = list(stream_frames([{"content": "x"}], finish_reason=finish_reason))[-1].response
    completed = model_response("x", finish_reason=finish_reason)

    assert (streamed.stop, streamed.stop_reason) == (stop, finish_reason)
    assert (completed.stop, completed.stop_reason) == (stop, finish_reason)


@pytest.mark.parametrize(
    ("provider_usage", "expected"),
    [
        ({}, None),
        (
            {"completion_tokens": 7},
            {"input_tokens": None, "output_tokens": 7, "total_tokens": None},
        ),
        (
            {"prompt_tokens": 0, "completion_tokens": 0, "total_tokens": 0},
            {"input_tokens": 0, "output_tokens": 0, "total_tokens": 0},
        ),
        # 厂商没给总量时由输入加输出补上。
        (
            {"prompt_tokens": 10, "completion_tokens": 2},
            {"input_tokens": 10, "output_tokens": 2, "total_tokens": 12},
        ),
    ],
)
def test_usage_preserves_unknown_and_explicit_zero(provider_usage, expected):
    """厂商未返回的字段不补零；一项都没有时整份用量为 ``None``，不覆盖 Run 已有的统计。"""
    stats = RunUsageStats()
    normalized = model_response("完成", usage=provider_usage).usage
    stats.add(normalized)
    result = stats.to_dict()
    if expected is None:
        assert normalized is None
        assert result is None
        stats.add(ModelUsage.of(input_tokens=10, output_tokens=2, total_tokens=12))
        previous = stats.to_dict()
        stats.add(normalized)
        assert stats.to_dict() == previous
    else:
        assert {key: result[key] for key in expected} == expected


@pytest.mark.parametrize(
    ("provider_usage", "cache"),
    [
        # OpenAI：明细对象里的命中与写入。
        (
            {"prompt_tokens_details": {"cached_tokens": 40, "cache_write_tokens": 25}},
            {"cache_hit_tokens": 40, "cache_write_tokens": 25, "cache_miss_tokens": 60},
        ),
        # DeepSeek：命中数写在顶层。
        (
            {"prompt_cache_hit_tokens": 30},
            {"cache_hit_tokens": 30, "cache_write_tokens": None, "cache_miss_tokens": 70},
        ),
        # 两种写法都有时以明细对象为准。
        (
            {"prompt_cache_hit_tokens": 30, "prompt_tokens_details": {"cached_tokens": 0}},
            {"cache_hit_tokens": 0, "cache_write_tokens": None, "cache_miss_tokens": 100},
        ),
        # 没有缓存明细：命中与未命中都未知，不当成零。
        ({}, {"cache_hit_tokens": None, "cache_write_tokens": None, "cache_miss_tokens": None}),
    ],
)
def test_cache_usage_reaches_run_usage_from_either_vendor_shape(provider_usage, cache):
    """缓存命中兼容两种厂商写法；写缓存一路进 Run 的用量快照。"""
    usage = {"prompt_tokens": 100, "completion_tokens": 5, "total_tokens": 105, **provider_usage}
    final = list(stream_frames([{"content": "x"}], usage=usage))[-1].response
    stats = RunUsageStats()
    stats.add(final.usage)

    assert stats.to_dict() == {
        "input_tokens": 100,
        "output_tokens": 5,
        "total_tokens": 105,
        "reasoning_tokens": None,
        **cache,
    }


@pytest.mark.asyncio
@pytest.mark.parametrize("details", ["invalid", [1, 2]])
async def test_malformed_usage_details_do_not_fail_completed_response(details):
    """实际 SDK 响应边界容忍厂商明细形状异常，完成的回答仍能交付。"""

    def handler(_request):
        completion = {
            "id": "r1",
            "created": 1,
            "model": "test",
            "object": "chat.completion",
            "choices": [
                {
                    "index": 0,
                    "finish_reason": "stop",
                    "message": {
                        "role": "assistant",
                        "content": "完成",
                    },
                }
            ],
            "usage": {
                "prompt_tokens": 10,
                "completion_tokens": 2,
                "total_tokens": 12,
                "prompt_tokens_details": details,
                "completion_tokens_details": details,
            },
        }
        return httpx.Response(200, json=completion)

    model = _model(handler)
    try:
        result = await model.complete_json([{"role": "user", "content": "go"}], tools=NO_TOOLS)
        stats = RunUsageStats()
        stats.add(result.usage)
        assert result.message["content"] == "完成"
        assert result.stop == "end"
        assert stats.total_tokens == 12
        assert stats.cache_hit_tokens is None
        assert stats.cache_write_tokens is None
        assert stats.cache_miss_tokens is None
        assert stats.reasoning_tokens is None
    finally:
        await model.close()


# --- classify_failure：按 SDK 异常类型、状态码与响应体里的错误码 ---------------------------


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("status_code", "code", "expected"),
    [
        (400, None, ErrorKind.MODEL_INVALID_REQUEST),
        (401, None, ErrorKind.MODEL_AUTH_FAILED),
        (402, None, ErrorKind.MODEL_INSUFFICIENT_QUOTA),
        (403, None, ErrorKind.MODEL_AUTH_FAILED),
        (404, None, ErrorKind.MODEL_NOT_FOUND),
        (405, None, ErrorKind.MODEL_NOT_FOUND),
        (408, None, ErrorKind.MODEL_TIMEOUT),
        (413, None, ErrorKind.MODEL_CONTEXT_WINDOW_EXCEEDED),
        (422, None, ErrorKind.MODEL_INVALID_REQUEST),
        (429, None, ErrorKind.MODEL_RATE_LIMITED),
        (500, None, ErrorKind.MODEL_SERVICE_ERROR),
        (503, None, ErrorKind.MODEL_SERVICE_ERROR),
        (529, None, ErrorKind.MODEL_SERVICE_ERROR),
        # 没登记的 4xx 不猜。
        (418, None, ErrorKind.MODEL_UNKNOWN),
        # 响应体里的错误码比状态码具体。
        (400, "context_length_exceeded", ErrorKind.MODEL_CONTEXT_WINDOW_EXCEEDED),
        (400, "content_filter", ErrorKind.MODEL_CONTENT_BLOCKED),
        (429, "insufficient_quota", ErrorKind.MODEL_INSUFFICIENT_QUOTA),
        (400, "model_not_found", ErrorKind.MODEL_NOT_FOUND),
        (400, "invalid_api_key", ErrorKind.MODEL_AUTH_FAILED),
        # 不认识的错误码回到状态码。
        (429, "provider_custom_code", ErrorKind.MODEL_RATE_LIMITED),
    ],
)
async def test_http_failures_are_classified_by_status_and_error_code(status_code, code, expected):
    """真实 SDK 把 HTTP 失败变成异常，归类只看状态码与错误码；厂商的原话另由响应体通道取出。"""

    def handler(_request):
        return httpx.Response(
            status_code,
            json={"error": {"message": "厂商的原话", "type": "error", "code": code}},
        )

    model = _model(handler)
    try:
        with pytest.raises(Exception) as raised:
            [frame async for frame in model.stream([], tools=NO_TOOLS)]
    finally:
        await model.close()

    assert OpenAIChatModel.classify_failure(raised.value) is expected
    assert extract_model_response_message(raised.value) == "厂商的原话"


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("transport_error", "expected"),
    [
        (httpx.ReadTimeout("slow"), ErrorKind.MODEL_TIMEOUT),
        (httpx.ConnectTimeout("slow"), ErrorKind.MODEL_TIMEOUT),
        (httpx.ConnectError("refused"), ErrorKind.MODEL_NETWORK_ERROR),
    ],
)
async def test_transport_failures_are_classified_by_sdk_exception_type(transport_error, expected):
    def handler(_request):
        raise transport_error

    model = _model(handler)
    try:
        with pytest.raises(Exception) as raised:
            await model.complete_json([], tools=NO_TOOLS)
    finally:
        await model.close()

    assert OpenAIChatModel.classify_failure(raised.value) is expected


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("code", "expected"),
    [
        ("context_length_exceeded", ErrorKind.MODEL_CONTEXT_WINDOW_EXCEEDED),
        ("insufficient_quota", ErrorKind.MODEL_INSUFFICIENT_QUOTA),
        ("provider_custom_code", ErrorKind.MODEL_UNKNOWN),
        (None, ErrorKind.MODEL_UNKNOWN),
    ],
)
async def test_error_event_inside_stream_is_classified_by_error_code(code, expected):
    """HTTP 200 的流里以事件形式到达的错误没有状态码，只能按响应体里的错误码归类。"""

    def handler(_request):
        return httpx.Response(
            200,
            headers={"content-type": "text/event-stream"},
            content="data: "
            + json.dumps({"error": {"message": "流中出错", "code": code}})
            + "\n\n",
        )

    model = _model(handler)
    try:
        with pytest.raises(Exception) as raised:
            [frame async for frame in model.stream([], tools=NO_TOOLS)]
    finally:
        await model.close()

    assert OpenAIChatModel.classify_failure(raised.value) is expected
    assert extract_model_response_message(raised.value) == "流中出错"


@pytest.mark.parametrize(
    "exc",
    [
        json.JSONDecodeError("not json", "<html>", 0),
        UnicodeDecodeError("utf-8", b"\xff", 0, 1, "invalid start byte"),
    ],
)
def test_undecodable_endpoint_answer_is_an_invalid_response(exc):
    """端点答了但不是模型接口的响应（如网站首页的 HTML）：归为无法识别的响应。"""
    assert OpenAIChatModel.classify_failure(exc) is ErrorKind.MODEL_INVALID_RESPONSE


@pytest.mark.parametrize(
    "exc", [ValueError("boom"), RuntimeError("timeout while waiting"), KeyError("status_code")]
)
def test_exceptions_from_outside_the_sdk_are_not_this_protocols(exc):
    """不是这种协议的异常返回 ``None``，由上层决定兜底，不按文案猜。"""
    assert OpenAIChatModel.classify_failure(exc) is None


@pytest.mark.asyncio
async def test_html_answer_to_a_stream_request_yields_no_frame():
    """错误端点答 200 + HTML：流里没有任何帧，由调用方（模型节点、探活）判为无法识别的响应。"""

    def handler(_request):
        return httpx.Response(
            200, headers={"content-type": "text/html"}, content="<html>welcome</html>"
        )

    model = _model(handler)
    try:
        assert [frame async for frame in model.stream([], tools=NO_TOOLS)] == []
    finally:
        await model.close()


@pytest.mark.asyncio
async def test_vendor_extensions_replay_only_to_the_connection_that_produced_them() -> None:
    """扩展字段整份保存（不认得的名字也存，如 MiniMax 的 ``reasoning_details``），只原样发回同一个连接；
    换了连接只发公共字段——A 家的推理原文不发给 B 家。"""
    requests: list[dict[str, Any]] = []

    def handler(request: httpx.Request) -> httpx.Response:
        requests.append(json.loads(request.content))
        return httpx.Response(200, json=sdk_completion("ok").model_dump(mode="json"))

    details = [{"type": "reasoning.text", "text": "先想", "signature": "sig"}]
    produced = model_response("答", reasoning_details=details).message
    assert produced["replay_state"]["payload"] == {"reasoning_details": details}  # type: ignore[typeddict-item]

    rows = [{"role": "user", "content": "q"}, produced, {"role": "user", "content": "再问"}]
    same = _model(handler)
    other = OpenAIChatModel(
        same.client, {"model": "test"}, ReplayOrigin(protocol="openai", connection_id="other")
    )
    await same.complete_json(rows, tools=NO_TOOLS)  # type: ignore[arg-type]
    await other.complete_json(rows, tools=NO_TOOLS)  # type: ignore[arg-type]
    await same.close()

    assert requests[0]["messages"][1]["reasoning_details"] == details
    assert "reasoning_details" not in requests[1]["messages"][1]
    assert all("replay_state" not in message for body in requests for message in body["messages"])


@pytest.mark.parametrize(
    "state",
    [
        {"origin": {"protocol": "openai"}, "payload": {}},
        {"origin": {"protocol": "bedrock", "connection_id": "x"}, "payload": {}},
        {"origin": {"protocol": "openai", "connection_id": "x"}, "payload": "raw"},
        "not-an-object",
    ],
)
def test_storage_boundary_rejects_malformed_replay_state(state: Any) -> None:
    """回放状态在读取边界校验一次外形，下游（发回、观测、改名）直接信任。"""
    with pytest.raises(ValueError, match="replay_state"):
        validate_message({"role": "assistant", "content": "a", "replay_state": state})


def test_replay_state_belongs_only_to_assistant_rows() -> None:
    state = {
        "origin": {"protocol": "openai", "connection_id": "x"},
        "payload": {"reasoning_content": "r"},
    }
    assert validate_message({"role": "assistant", "content": "a", "replay_state": state})
    with pytest.raises(ValueError, match="replay_state"):
        validate_message({"role": "user", "content": "a", "replay_state": state})
