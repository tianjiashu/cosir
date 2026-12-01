"""``probe_chat_model`` 的探活契约测试。

单一职责：只验证探活入口自身——成功判据（第一帧即通过并关闭流与模型）、失败归类（没有任何帧 /
鉴权 / 端点不存在 / 请求被拒 / 限流 / 上游错误 / 网络 / 超时 / 构建失败，与 Run 失败同一套
``ErrorKind``）、厂商原话只走 ``vendor_message``，以及探活与运行期请求有意保留的差异。不覆盖
service 层的结果映射（见 ``test_model_config_contract.py``）；SDK 异常的归类表见 ``test_openai_model``。
"""

from __future__ import annotations

import asyncio
import json
from dataclasses import replace
from typing import Any

import httpx
import openai
import pytest

from app.core.agents.resolved_model import ResolvedModel
from app.core.llm_provider import model_probe
from app.core.llm_provider.model_probe import probe_chat_model
from app.models.enums.error_kind import ErrorKind
from tests.model_fixtures import stream_frames

_MATERIALIZED = ResolvedModel(
    model_config_id="test/m1",
    connection_id="test",
    protocol="openai",
    base_url="https://example.test/v1",
    api_key="sk-test",
    model_name="demo-model",
    context_window_k=64,
    effort_levels=(),
    supports_image=False,
)


class _FakeStream:
    """最小异步流替身：可产出流帧、抛异常或永久挂起，并记录是否被关闭。"""

    def __init__(
        self,
        frames: int = 0,
        error: Exception | None = None,
        hang: bool = False,
        close_error: Exception | None = None,
    ) -> None:
        self._frames = list(stream_frames([{"content": "pong"}] * frames)) if frames else []
        self._error = error
        self._hang = hang
        self._close_error = close_error
        self.closed = False
        self.consumed = 0

    def __aiter__(self) -> _FakeStream:
        return self

    async def __anext__(self) -> Any:
        if self._hang:
            await asyncio.sleep(60)
        if self._error is not None:
            raise self._error
        if not self._frames:
            raise StopAsyncIteration
        self.consumed += 1
        return self._frames.pop(0)

    async def aclose(self) -> None:
        self.closed = True
        if self._close_error is not None:
            raise self._close_error


class _FakeModel:
    """最小模型替身：``stream`` 返回预设流，并记下这次请求。"""

    def __init__(self, stream: _FakeStream) -> None:
        self._stream = stream
        self.requests: list[tuple[list[Any], Any]] = []
        self.closed = False

    def stream(self, messages: Any, *, tools: Any) -> _FakeStream:
        self.requests.append((list(messages), tools))
        return self._stream

    async def close(self) -> None:
        self.closed = True


def _install_model(monkeypatch: pytest.MonkeyPatch, stream: _FakeStream) -> _FakeModel:
    """把探活使用的模型构建入口替换为返回给定流的替身。"""

    model = _FakeModel(stream)
    monkeypatch.setattr(model_probe, "build_chat_model", lambda settings: model)
    return model


def _status_error(
    status: int, *, message: str = "boom", body: object = None
) -> openai.APIStatusError:
    """构造带状态码的 openai 错误（与真实 SDK 异常同族）。"""

    request = httpx.Request("POST", "https://example.test/v1/chat/completions")
    response = httpx.Response(status, request=request)
    return openai.APIStatusError(message, response=response, body=body)


@pytest.mark.asyncio
async def test_probe_succeeds_on_first_frame_and_closes_stream_and_model(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """第一帧即视为可用，且必须关闭流与模型。潜在缺陷：悬挂连接或消费整段生成。"""

    stream = _FakeStream(frames=2)
    model = _install_model(monkeypatch, stream)

    outcome = await probe_chat_model(_MATERIALIZED)

    assert outcome.ok is True
    assert outcome.failure_kind is None
    assert outcome.vendor_message is None
    assert outcome.detail == ""
    assert stream.consumed == 1
    assert stream.closed is True
    assert model.closed is True


@pytest.mark.asyncio
async def test_probe_sends_a_minimal_request_through_the_runtime_builder(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """探活复用运行期的模型构建入口；有意保留的差异只有：不带工具与上下文、输出压到最小、不带推理强度。"""

    built: list[ResolvedModel] = []
    model = _FakeModel(_FakeStream(frames=1))

    def build(settings: ResolvedModel) -> _FakeModel:
        built.append(settings)
        return model

    monkeypatch.setattr(model_probe, "build_chat_model", build)
    configured = replace(
        _MATERIALIZED,
        effort_levels=("low", "high"),
        reasoning_effort="high",
        max_tokens=8000,
        temperature=0.3,
    )

    assert (await probe_chat_model(configured)).ok is True

    [settings] = built
    # 连接、模型与其余偏好原样沿用；只压输出上限、去掉推理强度。
    assert settings == replace(configured, max_tokens=settings.max_tokens, reasoning_effort=None)
    assert settings.max_tokens is not None and 0 < settings.max_tokens <= 64
    [(messages, tools)] = model.requests
    assert [message["role"] for message in messages] == ["user"]
    assert tools.schemas == () and tools.admitted == frozenset()


@pytest.mark.asyncio
async def test_probe_reports_invalid_response_when_stream_has_no_frame(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """端点有响应但流里没有任何帧（如 Base URL 打到返回 HTML 的站点）必须判失败。

    潜在缺陷（历史事故）：只看 HTTP 200 就判连接成功，运行期却因流里没有内容直接失败。
    """

    stream = _FakeStream()
    model = _install_model(monkeypatch, stream)

    outcome = await probe_chat_model(_MATERIALIZED)

    assert outcome.ok is False
    assert outcome.failure_kind is ErrorKind.MODEL_INVALID_RESPONSE
    assert outcome.detail == "stream produced no frame"
    assert stream.closed is True
    assert model.closed is True


@pytest.mark.asyncio
async def test_probe_classifies_http_statuses(monkeypatch: pytest.MonkeyPatch) -> None:
    """HTTP 失败归到与 Run 失败同一套错误种类。潜在缺陷：所有失败都归为一个 code。"""

    cases = {
        401: ErrorKind.MODEL_AUTH_FAILED,
        403: ErrorKind.MODEL_AUTH_FAILED,
        402: ErrorKind.MODEL_INSUFFICIENT_QUOTA,
        404: ErrorKind.MODEL_NOT_FOUND,
        400: ErrorKind.MODEL_INVALID_REQUEST,
        429: ErrorKind.MODEL_RATE_LIMITED,
        503: ErrorKind.MODEL_SERVICE_ERROR,
    }
    for status, expected in cases.items():
        _install_model(monkeypatch, _FakeStream(error=_status_error(status)))
        outcome = await probe_chat_model(_MATERIALIZED)
        assert outcome.ok is False
        assert outcome.failure_kind is expected, status
        # 日志用的细节只有异常类型名。
        assert outcome.detail == "APIStatusError"


@pytest.mark.asyncio
async def test_probe_carries_vendor_message_only_from_the_response_body(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """厂商的原话取自响应体的 ``message``；异常自身的文本（可能带 Key 或请求片段）不进任何字段。"""

    _install_model(
        monkeypatch,
        _FakeStream(
            error=_status_error(
                400,
                message="key sk-secret-leak is invalid",
                body={"message": "此模型要求 temperature 为 1", "code": None},
            )
        ),
    )
    with_body = await probe_chat_model(_MATERIALIZED)
    assert with_body.failure_kind is ErrorKind.MODEL_INVALID_REQUEST
    assert with_body.vendor_message == "此模型要求 temperature 为 1"
    assert "sk-secret-leak" not in with_body.detail

    _install_model(
        monkeypatch,
        _FakeStream(error=_status_error(401, message="key sk-secret-leak is invalid")),
    )
    without_body = await probe_chat_model(_MATERIALIZED)
    assert without_body.failure_kind is ErrorKind.MODEL_AUTH_FAILED
    assert without_body.vendor_message is None
    assert "sk-secret-leak" not in without_body.detail


@pytest.mark.asyncio
async def test_probe_classifies_network_and_invalid_payload(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """连接失败与不可解析的响应分别归类；认不出的异常不按文案猜，归未知。"""

    _install_model(monkeypatch, _FakeStream(error=httpx.ConnectError("connect failed")))
    network = await probe_chat_model(_MATERIALIZED)
    assert network.failure_kind is ErrorKind.MODEL_NETWORK_ERROR

    _install_model(
        monkeypatch, _FakeStream(error=json.JSONDecodeError("not json", "<html>", 0))
    )
    invalid = await probe_chat_model(_MATERIALIZED)
    assert invalid.failure_kind is ErrorKind.MODEL_INVALID_RESPONSE

    _install_model(
        monkeypatch,
        _FakeStream(error=ValueError("No generation chunks were returned")),
    )
    unknown = await probe_chat_model(_MATERIALIZED)
    assert unknown.failure_kind is ErrorKind.MODEL_UNKNOWN
    assert unknown.detail == "ValueError"


@pytest.mark.asyncio
async def test_probe_times_out(monkeypatch: pytest.MonkeyPatch) -> None:
    """整体探测受 timeout 约束。潜在缺陷：端点不回包时无限等待。"""

    stream = _FakeStream(hang=True)
    model = _install_model(monkeypatch, stream)

    outcome = await probe_chat_model(_MATERIALIZED, timeout_seconds=0.05)

    assert outcome.ok is False
    assert outcome.failure_kind is ErrorKind.MODEL_TIMEOUT
    assert stream.closed is True
    assert model.closed is True


@pytest.mark.asyncio
async def test_probe_reports_build_failure_instead_of_raising(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """模型构建失败同样归一为失败结果，不向调用方抛业务异常。"""

    def build(_settings: ResolvedModel) -> Any:
        raise RuntimeError("cannot build client")

    monkeypatch.setattr(model_probe, "build_chat_model", build)

    outcome = await probe_chat_model(_MATERIALIZED)

    assert outcome.ok is False
    assert outcome.failure_kind is ErrorKind.MODEL_UNKNOWN
    assert outcome.detail == "RuntimeError"


@pytest.mark.asyncio
async def test_stream_close_failure_does_not_downgrade_a_successful_probe(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """已经读到第一帧后，关闭流失败不改变结论，模型仍被关闭。"""

    stream = _FakeStream(frames=1, close_error=RuntimeError("close exploded"))
    model = _install_model(monkeypatch, stream)

    outcome = await probe_chat_model(_MATERIALIZED)

    assert outcome.ok is True
    assert model.closed is True
