"""模型目录发现：请求打到 ``<base_url>/models``，成功给出模型列表，失败带回原因而不是空列表。

网络换成 MockTransport，其余走真实 SDK（``OpenAIChatModel.discover``）与发现服务。
"""

import asyncio
from collections.abc import Callable
from typing import Any

import httpx
import pytest
from fastapi.testclient import TestClient

from app.api.configuration import models as models_api
from app.app import app
from app.config.constant import Constant
from app.core.llm_provider.openai import openai_model
from app.core.llm_provider.base.discovered_model import DiscoveredModel
from app.models.enums.error_kind import ErrorKind
from app.service.model_config.connection_test_result import ModelConfigTestResult
from app.service.model_config.model_discovery_service import (
    ModelDiscoveryResult,
    ModelDiscoveryService,
)
from app.service.model_config.probe_failure_messages import probe_failure_message
from tests.http_test_support import TRUSTED_HEADERS

_CATALOG = {"object": "list", "data": [{"id": "model-a", "object": "model"}]}


@pytest.fixture
def remote(monkeypatch: pytest.MonkeyPatch) -> Callable[[Any], list[httpx.Request]]:
    """把发现请求的网络换成给定的 handler，返回收到的请求列表；关掉 SDK 重试，免得失败用例等退避。"""

    monkeypatch.setattr(Constant.LLM, "MAX_RETRIES", 0)

    def install(handler: Any) -> list[httpx.Request]:
        requests: list[httpx.Request] = []

        def record(request: httpx.Request) -> httpx.Response:
            requests.append(request)
            return handler(request)

        monkeypatch.setattr(
            openai_model,
            "build_proxy_async_client",
            lambda _url, **kwargs: httpx.AsyncClient(
                transport=httpx.MockTransport(record), timeout=kwargs["timeout"]
            ),
        )
        return requests

    return install


async def _discover(base_url: str = "https://example.com/v1") -> ModelDiscoveryResult:
    return await ModelDiscoveryService().discover(
        protocol="openai", base_url=base_url, api_key="secret"
    )


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("base_url", "requested"),
    [
        ("https://example.com/v1", "https://example.com/v1/models"),
        ("https://example.com/v1/", "https://example.com/v1/models"),
        ("https://example.com/custom/openai", "https://example.com/custom/openai/models"),
    ],
)
async def test_discover_requests_models_under_the_base_path_with_bearer_key(
    remote, base_url: str, requested: str
) -> None:
    """追加 ``/models`` 时保留 OpenAI 协议地址通常包含的 ``/v1`` 前缀，并使用 Bearer 鉴权。"""

    requests = remote(lambda _request: httpx.Response(200, json=_CATALOG))

    result = await _discover(base_url)

    assert result == ModelDiscoveryResult(models=(DiscoveredModel(model_name="model-a"),))
    assert [(str(request.url), request.method) for request in requests] == [(requested, "GET")]
    assert requests[0].headers["authorization"] == "Bearer secret"


@pytest.mark.asyncio
async def test_discover_keeps_non_empty_unique_model_names_in_remote_order(remote) -> None:
    """目录只接受非空字符串 id，去首尾空白并按远端顺序去重（重名取第一条）；只有 id 时能力全部留给用户声明。"""

    remote(
        lambda _request: httpx.Response(
            200,
            json={
                "object": "list",
                "data": [
                    {"id": "model-b"},
                    {"id": " model-a "},
                    {"id": "model-b"},
                    {"id": ""},
                    {"id": 123},
                ],
            },
        )
    )

    result = await _discover()

    assert [model.model_name for model in result.models] == ["model-b", "model-a"]
    assert all(
        (m.display_name, m.context_window_k, m.supports_image, m.effort_levels)
        == (None, None, None, None)
        for m in result.models
    )
    assert (result.error_code, result.error_message, result.vendor_message) == (None, None, None)


@pytest.mark.asyncio
async def test_discover_reads_capabilities_the_vendor_reports(remote) -> None:
    """厂商自报的能力（DeepSeek 的写法）读成预填值；用 DeepSeek 实际返回的形状。"""

    remote(
        lambda _request: httpx.Response(
            200,
            json={
                "object": "list",
                "data": [
                    {
                        "id": "deepseek-flash",
                        "object": "model",
                        "owned_by": "deepseek",
                        "name": "DeepSeek-V4.1-Flash",
                        "context_window": 1048576,
                        "max_output_tokens": 393216,
                        "input_modalities": ["text", "image"],
                        "output_modalities": ["text"],
                        "effort": {"supported_levels": ["low", "high", "max"], "default_level": "high"},
                    },
                    {
                        "id": "deepseek-v4-pro",
                        "name": "DeepSeek-V4-Pro",
                        "context_window": 1048576,
                        "input_modalities": ["text"],
                        "effort": {"supported_levels": ["max", "minimal", "low"]},
                    },
                ],
            },
        )
    )

    result = await _discover()

    assert result.models == (
        DiscoveredModel(
            model_name="deepseek-flash",
            display_name="DeepSeek-V4.1-Flash",
            context_window_k=1048,
            supports_image=True,
            effort_levels=("low", "high", "max"),
        ),
        # 档位按强度次序排、不认得的丢掉；只收文本就是不支持图片。
        DiscoveredModel(
            model_name="deepseek-v4-pro",
            display_name="DeepSeek-V4-Pro",
            context_window_k=1048,
            supports_image=False,
            effort_levels=("low", "max"),
        ),
    )


@pytest.mark.asyncio
async def test_each_capability_the_vendor_omits_or_garbles_is_left_to_the_user(remote) -> None:
    """能力逐项读：缺的或形状不对的那一项为 ``None``；档位字段在却没有认得的档位时为空，不套默认档位。"""

    remote(
        lambda _request: httpx.Response(
            200,
            json={
                "data": [
                    {"id": "only-window", "context_window": 128000},
                    {"id": "garbled", "name": " ", "context_window": "big", "input_modalities": "image", "effort": []},
                    {"id": "unknown-levels", "effort": {"supported_levels": ["minimal", "none"]}},
                ]
            },
        )
    )

    result = await _discover()

    assert result.models == (
        DiscoveredModel(model_name="only-window", context_window_k=128),
        DiscoveredModel(model_name="garbled"),
        DiscoveredModel(model_name="unknown-levels", effort_levels=()),
    )


@pytest.mark.asyncio
async def test_empty_catalog_is_a_success_not_a_failure(remote) -> None:
    """接口答了但一个模型都没有：成功、列表为空、没有错误原因。"""

    remote(lambda _request: httpx.Response(200, json={"object": "list", "data": []}))

    assert await _discover() == ModelDiscoveryResult()


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("status_code", "body", "kind", "vendor_message"),
    [
        (
            401,
            {"error": {"message": "Invalid API key", "code": "invalid_api_key"}},
            ErrorKind.MODEL_AUTH_FAILED,
            "Invalid API key",
        ),
        (403, {"error": {"message": "forbidden"}}, ErrorKind.MODEL_AUTH_FAILED, "forbidden"),
        (404, None, ErrorKind.MODEL_NOT_FOUND, None),
        (429, {"error": {"message": "slow down"}}, ErrorKind.MODEL_RATE_LIMITED, "slow down"),
        (503, None, ErrorKind.MODEL_SERVICE_ERROR, None),
    ],
)
async def test_http_failure_carries_kind_controlled_message_and_vendor_words(
    remote, status_code: int, body: Any, kind: ErrorKind, vendor_message: str | None
) -> None:
    """「鉴权失败」和「接口没有模型」对用户是两件事：失败带错误种类、受控文案与厂商原话。"""

    remote(
        lambda _request: httpx.Response(status_code, json=body)
        if body is not None
        else httpx.Response(status_code, text="plain failure")
    )

    result = await _discover()

    assert result == ModelDiscoveryResult(
        error_code=kind.value,
        error_message=probe_failure_message(kind),
        vendor_message=vendor_message,
    )


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("transport_error", "kind"),
    [
        (httpx.ConnectError("refused"), ErrorKind.MODEL_NETWORK_ERROR),
        (httpx.ReadTimeout("slow"), ErrorKind.MODEL_TIMEOUT),
    ],
)
async def test_transport_failure_is_reported_not_raised(
    remote, transport_error: Exception, kind: ErrorKind
) -> None:
    def fail(_request: httpx.Request) -> httpx.Response:
        raise transport_error

    remote(fail)

    result = await _discover()

    assert (result.models, result.error_code) == ((), kind.value)
    assert result.error_message == probe_failure_message(kind)


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "answer",
    [
        httpx.Response(200, headers={"content-type": "text/html"}, content="<html>hi</html>"),
        httpx.Response(200, json={"data": "invalid"}),
    ],
    ids=["html", "malformed-catalog"],
)
async def test_unusable_answer_is_a_failure_with_a_reason(remote, answer: httpx.Response) -> None:
    """地址填错打到别的站点、或目录形状不对：不抛给表单，也不伪装成「没有模型」。"""

    remote(lambda _request: answer)

    result = await _discover()

    assert result.models == ()
    # SDK 对这类应答不报错（网页被原样当字符串返回），由协议实现显式判为「不是可用的模型响应」。
    assert result.error_code == ErrorKind.MODEL_INVALID_RESPONSE.value
    assert result.error_message == probe_failure_message(ErrorKind.MODEL_INVALID_RESPONSE)


@pytest.mark.asyncio
async def test_base_url_without_scheme_is_a_failure_not_an_exception(remote) -> None:
    remote(lambda _request: httpx.Response(200, json=_CATALOG))

    result = await _discover("example.com/v1")

    assert result.models == ()
    assert result.error_code is not None


@pytest.mark.asyncio
async def test_cancellation_is_not_swallowed(monkeypatch: pytest.MonkeyPatch) -> None:
    """表单关掉时请求被取消：取消照常向上传播，不变成一次「发现失败」。"""

    async def cancelled(**_kwargs: Any) -> list[DiscoveredModel]:
        raise asyncio.CancelledError

    monkeypatch.setattr(openai_model.OpenAIChatModel, "discover", cancelled)

    with pytest.raises(asyncio.CancelledError):
        await _discover()


# --- HTTP 接口：发现与连接测试的响应形状 ---------------------------------------------------


def test_discover_route_returns_models_or_the_failure_reason(remote) -> None:
    assert models_api  # 导入即注册路由
    client = TestClient(app, headers=TRUSTED_HEADERS)
    payload = {"protocol": "openai", "base_url": "https://example.com/v1/", "api_key": "secret"}

    remote(lambda _request: httpx.Response(200, json=_CATALOG))
    found = client.post("/configuration/model-connections/discover", json=payload)
    assert found.status_code == 200
    assert found.json() == {
        "models": [
            {
                "model_name": "model-a",
                "display_name": None,
                "context_window_k": None,
                "supports_image": None,
                "effort_levels": None,
            }
        ],
        "error_code": None,
        "error_message": None,
        "vendor_message": None,
    }

    remote(lambda _request: httpx.Response(401, json={"error": {"message": "Invalid API key"}}))
    failed = client.post("/configuration/model-connections/discover", json=payload)
    # 远端失败不打断配置表单：仍是 200，原因在响应体里。
    assert failed.status_code == 200
    assert failed.json() == {
        "models": [],
        "error_code": "model_auth_failed",
        "error_message": probe_failure_message(ErrorKind.MODEL_AUTH_FAILED),
        "vendor_message": "Invalid API key",
    }


def test_connection_test_route_carries_vendor_message(monkeypatch: pytest.MonkeyPatch) -> None:
    assert models_api  # 导入即注册路由

    async def test_draft(self: Any, **_kwargs: Any) -> ModelConfigTestResult:
        return ModelConfigTestResult(
            success=False,
            elapsed_ms=7,
            error_code="model_invalid_request",
            error_message="请求被拒绝",
            vendor_message="此模型要求 temperature 为 1",
        )

    monkeypatch.setattr(models_api.ModelConfigService, "test_draft", test_draft)

    response = TestClient(app, headers=TRUSTED_HEADERS).post(
        "/configuration/model-connections/test",
        json={
            "protocol": "openai",
            "base_url": "https://example.com/v1",
            "api_key": "secret",
            "model_name": "demo-model",
            "context_window_k": 8,
        },
    )

    assert response.status_code == 200
    assert response.json() == {
        "success": False,
        "elapsed_ms": 7,
        "error_code": "model_invalid_request",
        "error_message": "请求被拒绝",
        "vendor_message": "此模型要求 temperature 为 1",
    }


def test_incomplete_endpoint_is_a_400_with_the_reason_not_a_server_error() -> None:
    """校验器抛出的 ``ValueError`` 挂在错误明细里：响应要能序列化（曾经在这里 500）。"""
    assert models_api  # 导入即注册路由
    client = TestClient(app, headers=TRUSTED_HEADERS)

    response = client.post(
        "/configuration/model-connections/discover",
        json={"protocol": "openai", "base_url": "", "api_key": ""},
    )

    assert response.status_code == 400
    detail = response.json()["detail"]
    assert detail["code"] == "configuration_invalid"
    assert "必须填写 API Key" in detail["errors"][0]["msg"]
    blank_anthropic = client.post(
        "/configuration/model-connections/test",
        json={"protocol": "anthropic", "base_url": "", "api_key": "", "model_name": " ", "context_window_k": 1},
    )
    assert blank_anthropic.status_code == 400
