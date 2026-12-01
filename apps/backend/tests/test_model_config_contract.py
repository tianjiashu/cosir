"""模型配置契约：文件格式、请求边界与连接测试。"""

import json

import pytest

from app.api.schemas.request.ModelConfigsAddRequest import ModelConfigsAddRequest
from app.api.schemas.request.ModelConfigTestRequest import ModelConfigTestRequest
from app.api.schemas.request.ModelConnectionCreateRequest import ModelConnectionCreateRequest
from app.api.schemas.request.ModelDiscoveryRequest import ModelDiscoveryRequest
from app.api.schemas.response.ModelConnectionResponse import ModelConnectionResponse
from app.core.agents.resolved_model import ResolvedModel
from app.core.llm_provider.model_probe import ModelProbeOutcome
from app.models.enums.error_kind import ErrorKind
from app.models.model_config_file import ModelConfigFile, ModelConnectionEntry, ModelEntry
from app.service.model_config.model_config_service import ModelConfigService
from app.service.model_config.probe_failure_messages import probe_failure_message


def _connection(**overrides: object) -> dict[str, object]:
    return {"id": "packy", "name": "Packy", "protocol": "openai", "base_url": "u", "api_key": "k", **overrides}


def test_file_accepts_minimal_hand_written_models_and_ids_survive_slashes() -> None:
    """手写时能力开关可省略；模型名带 ``/`` 时 id 仍按第一个 ``/`` 拆分。"""

    document = ModelConfigFile.model_validate_json(
        '{"connections": [{"id": "packy", "name": "Packy", "protocol": "openai", "base_url": "u", "api_key": "k",'
        ' "models": [{"model_name": "deepseek-ai/DeepSeek-V3", "context_window_k": 64}]}]}'
    )

    connection, model = document.find("packy/deepseek-ai/DeepSeek-V3")
    assert (connection.name, model.supports_image) == ("Packy", False)
    with pytest.raises(KeyError):
        document.find("packy/missing")
    with pytest.raises(KeyError):
        document.find("nobody/deepseek-ai/DeepSeek-V3")


@pytest.mark.parametrize(
    ("connections", "message"),
    [
        ([_connection(extra=1)], "extra"),
        ([_connection(id="Packy")], "pattern"),
        ([_connection(id="a/b")], "pattern"),
        ([_connection(models=[{"model_name": "m", "context_window_k": 0}])], "greater than 0"),
        (
            [_connection(models=[{"model_name": "m", "context_window_k": 8}] * 2)],
            "重名模型",
        ),
        ([_connection(), _connection(name="Other")], "id 不能重复"),
        ([_connection(), _connection(id="other")], "name 不能重复"),
    ],
)
def test_file_rejects_what_would_break_lookups(connections: list, message: str) -> None:
    """多余字段、非法连接 id、非正上下文窗口与各种重名都在读取边界拒绝。"""

    with pytest.raises(ValueError, match=message):
        # 文件只经 JSON 读取：严格模式下按 JSON 语义校验（数组即元组，不做类型转换）。
        ModelConfigFile.model_validate_json(json.dumps({"connections": connections}))


def test_new_connection_id_is_a_free_slug() -> None:
    document = ModelConfigFile(connections=(ModelConnectionEntry(**_connection()),))

    assert document.new_connection_id("Packy Code!") == "packy-code"
    assert document.new_connection_id("packy") == "packy-2"
    assert document.new_connection_id("深度求索") == "connection"


def test_requests_require_models_and_normalize_connection_fields() -> None:
    """新建连接必须带至少一个模型、模型互不重名；地址去末尾斜杠，空白字段被拒绝。"""

    request = ModelConnectionCreateRequest(
        name="本地模型",
        protocol="openai",
        base_url="https://example.com/v1/",
        api_key="secret",
        models=[{"model_name": " demo-model ", "context_window_k": 128}],
    )

    assert request.base_url == "https://example.com/v1"
    assert request.models[0].to_entry() == ModelEntry(model_name="demo-model", context_window_k=128)
    for models in ([], [{"model_name": "m"}]):
        with pytest.raises(ValueError):
            ModelConnectionCreateRequest(
                name="n", protocol="openai", base_url="u", api_key="k", models=models
            )
    with pytest.raises(ValueError, match="duplicate"):
        ModelConfigsAddRequest(
            models=[
                {"model_name": "m", "context_window_k": 8},
                {"model_name": "m", "context_window_k": 16},
            ]
        )
    with pytest.raises(ValueError):
        ModelConfigTestRequest(
            protocol="openai",
            base_url="https://example.com/v1",
            api_key=" ",
            model_name="m",
            context_window_k=8,
        )


def test_address_and_key_are_always_required_for_every_protocol() -> None:
    """地址与 Key 一律必填、不分协议：不回落到官方地址或本机凭据（Anthropic 协议也会接兼容的第三方地址）。"""

    trimmed = ModelDiscoveryRequest(protocol="anthropic", base_url=" https://api.anthropic.com ", api_key=" k ")
    assert (trimmed.base_url, trimmed.api_key) == ("https://api.anthropic.com", "k")
    for protocol in ("anthropic", "openai"):
        with pytest.raises(ValueError, match="必须填写 API Key"):
            ModelDiscoveryRequest(protocol=protocol, base_url="https://example.com", api_key="  ")
        with pytest.raises(ValueError, match="必须填写 API 地址"):
            ModelDiscoveryRequest(protocol=protocol, base_url="  ", api_key="k")
    test = ModelConfigTestRequest(
        protocol="anthropic",
        base_url="https://api.anthropic.com",
        api_key="k",
        model_name="claude-opus-5-5",
        context_window_k=1000,
        supports_image=True,
        effort_levels=["low", "medium", "high", "xhigh", "max"],
    )
    assert test.to_entry().effort_levels == ("low", "medium", "high", "xhigh", "max")
    with pytest.raises(ValueError):
        ModelDiscoveryRequest(protocol="bedrock", base_url="u", api_key="k")
    # 文件读取边界是同一条规则。
    assert ModelConnectionEntry(id="a", name="A", protocol="anthropic", base_url="https://api.anthropic.com", api_key="k")
    with pytest.raises(ValueError, match="必须填写 API 地址"):
        ModelConnectionEntry(id="a", name="A", protocol="anthropic", base_url="", api_key="k")


def test_connection_response_carries_model_ids_and_key_for_local_edit_form() -> None:
    connection = ModelConnectionEntry.model_validate_json(
        json.dumps(_connection(models=[{"model_name": "demo-model", "context_window_k": 64}]))
    )

    response = ModelConnectionResponse.from_entry(connection)

    assert response.api_key == "k"
    assert [(m.config_id, m.connection_id, m.context_window_k) for m in response.models] == [
        ("packy/demo-model", "packy", 64)
    ]


@pytest.mark.asyncio
async def test_draft_connection_test_uses_the_submitted_endpoint_and_model(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """未保存测试必须把「连接 + 模型」解析为 ``ResolvedModel`` 后送入真实探活入口。"""

    captured: list[ResolvedModel] = []

    async def fake_probe(model_settings: ResolvedModel, **kwargs: object) -> ModelProbeOutcome:
        captured.append(model_settings)
        return ModelProbeOutcome(ok=True, elapsed_ms=12)

    monkeypatch.setattr(
        "app.service.model_config.model_config_service.probe_chat_model", fake_probe
    )

    result = await ModelConfigService().test_draft(
        protocol="openai",
        base_url="https://example.com/v1",
        api_key="secret",
        model=ModelEntry(
            model_name="demo-model",
            context_window_k=128,
            effort_levels=("low", "high", "max"),
            supports_image=True,
        ),
    )

    assert (result.success, result.elapsed_ms) == (True, 12)
    settings = captured[0]
    assert (settings.base_url, settings.api_key, settings.model_name) == (
        "https://example.com/v1",
        "secret",
        "demo-model",
    )
    assert settings.context_window_k == 128
    assert settings.effort_levels == ("low", "high", "max")
    assert settings.supports_image


@pytest.mark.asyncio
async def test_connection_failure_exposes_stable_code_and_controlled_message(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """探活失败透出模型错误种类的稳定取值、受控文案与厂商原话，探活的日志细节不进结果。"""

    async def fake_probe(model_settings: ResolvedModel, **kwargs: object) -> ModelProbeOutcome:
        return ModelProbeOutcome(
            ok=False,
            elapsed_ms=608,
            failure_kind=ErrorKind.MODEL_INVALID_RESPONSE,
            vendor_message="此模型要求 temperature 为 1",
            detail="<!doctype html>",
        )

    monkeypatch.setattr(
        "app.service.model_config.model_config_service.probe_chat_model", fake_probe
    )
    result = await ModelConfigService().test_draft(
        protocol="openai",
        base_url="https://www.packyapi.ai",
        api_key="secret",
        model=ModelEntry(model_name="qwen3.8-flash", context_window_k=1000),
    )

    assert result.success is False
    assert result.error_code == "model_invalid_response"
    assert result.elapsed_ms == 608
    assert result.error_message == probe_failure_message(ErrorKind.MODEL_INVALID_RESPONSE)
    assert result.vendor_message == "此模型要求 temperature 为 1"
    assert "<!doctype" not in (result.error_message or "")


@pytest.mark.asyncio
async def test_connection_failure_without_a_kind_falls_back_to_unknown(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """探活没给出种类时按未知模型错误处理，文案回退到通用的排查提示。"""

    async def fake_probe(model_settings: ResolvedModel, **kwargs: object) -> ModelProbeOutcome:
        return ModelProbeOutcome(ok=False, elapsed_ms=3)

    monkeypatch.setattr(
        "app.service.model_config.model_config_service.probe_chat_model", fake_probe
    )
    result = await ModelConfigService().test_draft(
        protocol="openai",
        base_url="https://example.com/v1",
        api_key="secret",
        model=ModelEntry(model_name="demo-model", context_window_k=8),
    )

    assert (result.success, result.error_code) == (False, "model_unknown")
    assert result.error_message == probe_failure_message(None)
    assert result.vendor_message is None


def test_probe_failure_messages_cover_the_kinds_a_connection_test_can_hit() -> None:
    """填连接时常见的失败各有针对性的文案；没登记的种类与 ``None`` 回退到通用文案。"""

    fallback = probe_failure_message(None)
    assert fallback.strip()
    for kind in (
        ErrorKind.MODEL_AUTH_FAILED,
        ErrorKind.MODEL_NOT_FOUND,
        ErrorKind.MODEL_INVALID_REQUEST,
        ErrorKind.MODEL_RATE_LIMITED,
        ErrorKind.MODEL_INSUFFICIENT_QUOTA,
        ErrorKind.MODEL_TIMEOUT,
        ErrorKind.MODEL_NETWORK_ERROR,
        ErrorKind.MODEL_INVALID_RESPONSE,
        ErrorKind.MODEL_SERVICE_ERROR,
    ):
        message = probe_failure_message(kind)
        assert message.strip() and message != fallback, kind
    assert probe_failure_message(ErrorKind.MODEL_UNKNOWN) == fallback
    # 不是模型错误的种类不会出现在这里，出现了也只给通用文案。
    assert probe_failure_message(ErrorKind.CANCELLED) == fallback


def test_service_has_no_second_model_call_implementation() -> None:
    """连接测试不得再自行实现一套 HTTP 调用。

    历史事故：手写非流式请求 + 只看 HTTP 状态码，把返回 HTML 首页的端点判为成功，而运行期
    因流里没有 chunk 直接失败。此断言防止第二套实现被重新引入。
    """

    assert not hasattr(ModelConfigService, "_acompletion_ping")
