from datetime import UTC, datetime

import pytest

from app.api.schemas.request.ModelConfigFieldsRequest import ModelConfigFieldsRequest
from app.core.agents.agent_profile import AgentProfile
from app.core.agents.agent_runtime_config import AgentRuntimeConfig
from app.core.agents.define_agents import main_agent
from app.core.agents.model_settings import ModelSettings, ModelSettingsError
from app.core.agents.resolved_model import ResolvedModel, resolve_model
from app.core.llm_provider import model_factory
from app.core.workflow.message_queue.session_message import RunLaunch
from app.models.enums.reasoning_effort import ReasoningEffort, closest_effort
from app.models.errors.input_errors import UserInputRejectedError
from app.models.model_config_file import ModelConnectionEntry
from app.models.model_config_record import ModelConfigRecord
from app.models.run.run_record import RunRecord
from tests.model_config_fixtures import model_config_record


def _run(*, reasoning_effort: ReasoningEffort | None) -> RunRecord:
    now = datetime.now(UTC)
    return RunRecord(
        id=1,
        session_id=2,
        status="running",
        created_at=now,
        updated_at=now,
        model_config_id="test/m7",
        reasoning_effort=reasoning_effort,
    )


def _profile() -> AgentProfile:
    """Agent 定义只带用户偏好；连接与能力字段来自本 Run 选中的模型配置。"""
    return AgentProfile(
        agent_id="main_agent",
        role="主 Agent",
        system_prompt="system",
        model_settings=ModelSettings(temperature=0.2, reasoning_effort="high"),
    )


def _model_config() -> ModelConfigRecord:
    return model_config_record(
        name="run", base_url="https://example.test", api_key="secret",
        model_name="profile-model",
        context_window_k=64,
        effort_levels=("low", "high", "max"),
        supports_image=False,
    )


def test_run_reasoning_effort_overrides_agent_profile() -> None:
    """本次 Run 选的强度压过 Agent 偏好，并原样进入模型请求参数；其余偏好与连接照常沿用。"""
    agent = AgentRuntimeConfig.resolve(_profile(), _model_config(), reasoning_effort="low")

    assert isinstance(agent.model, ResolvedModel)
    assert (agent.model.model_name, agent.model.context_window_k) == ("profile-model", 64)
    assert (agent.model.reasoning_effort, agent.model.temperature) == ("low", 0.2)

    parameters = model_factory.build_chat_model(agent.model).parameters
    assert parameters["model"] == "profile-model"
    assert parameters["temperature"] == 0.2
    assert parameters["extra_body"]["reasoning_effort"] == "low"


@pytest.mark.parametrize("effort", ["low", "medium", "high", "xhigh", "max"])
def test_profile_reasoning_effort_survives_configuration_and_run_round_trip(effort):
    settings = ModelSettings.from_json({"reasoning_effort": effort, "temperature": 0.2})
    launch = RunLaunch(model_config_id="test/m7", reasoning_effort=settings.reasoning_effort)
    assert RunLaunch.model_validate(launch.model_dump()).reasoning_effort == effort
    assert settings.to_dict() == {"reasoning_effort": effort, "temperature": 0.2}


@pytest.mark.parametrize("effort", ["ultra", "", "HIGH", 1, True, None])
def test_invalid_profile_reasoning_effort_fails_at_configuration_boundary(effort):
    with pytest.raises(ModelSettingsError):
        ModelSettings.from_json({"reasoning_effort": effort})


@pytest.mark.parametrize(
    ("levels", "preferred", "expected"),
    [
        (("low", "high", "max"), "high", "high"),
        # 没有这一档：取最接近的，距离相同取较低的一档。
        (("low", "high", "max"), "medium", "low"),
        (("low", "high", "max"), "xhigh", "high"),
        (("low", "medium"), "max", "medium"),
        (("xhigh", "max"), "low", "xhigh"),
        # 模型没有档位或没有偏好：请求里不带强度。
        ((), "high", None),
        (("low", "high"), None, None),
    ],
)
def test_effort_converges_to_the_levels_the_model_has(levels, preferred, expected) -> None:
    assert closest_effort(levels, preferred) == expected


def test_agent_preference_outside_the_model_levels_never_fails_the_run() -> None:
    """Agent 偏好写的人不知道最终用哪个模型：模型没有这一档时取最接近的，没有档位时不带强度。"""
    preference = ModelSettings(reasoning_effort="xhigh")

    three = resolve_model(model_config_record(model_name="m", context_window_k=8), preference)
    none = resolve_model(
        model_config_record(model_name="m", context_window_k=8, effort_levels=()), preference
    )

    assert three.reasoning_effort == "high"
    assert none.reasoning_effort is None


def test_model_added_with_default_fields_starts_a_main_agent_run() -> None:
    """按界面默认值添加的模型（只填模型名与上下文窗口）必须能直接开主 Agent 的 Run。

    回归：此前「推理强度」开关默认不勾，而主 Agent 固定偏好 ``high``，模型解析直接抛 ``ValueError``，
    连接测试能过、能保存，一发消息 Run 就以 workflow 失败落定。
    """
    entry = ModelConfigFieldsRequest(model_name="plain-model", context_window_k=128).to_entry()
    connection = ModelConnectionEntry(id="c", name="c", protocol="openai", base_url="https://example.test", api_key="k")
    config = ModelConfigRecord(connection, entry)

    agent = AgentRuntimeConfig.resolve(main_agent(), config)
    model = model_factory.build_chat_model(agent.model)

    assert agent.model.reasoning_effort == "high"
    assert model.parameters["extra_body"]["reasoning_effort"] == "high"


def test_request_carries_no_unset_preferences() -> None:
    """没有指定的偏好不进请求体：显式 ``null`` 与不带参数在部分厂商那里不是一回事。"""
    settings = resolve_model(
        model_config_record(model_name="m", context_window_k=8, effort_levels=()),
        ModelSettings(),
    )

    parameters = model_factory.build_chat_model(settings).parameters

    assert set(parameters) == {"model", "extra_body"}
    assert "reasoning_effort" not in parameters["extra_body"]


def test_user_chosen_effort_outside_the_model_levels_is_rejected_at_send(monkeypatch) -> None:
    from app.service.model_config.model_config_service import ModelConfigService

    service = ModelConfigService()
    config = model_config_record(model_name="m", context_window_k=8)
    monkeypatch.setattr(service, "get_config", lambda _id: config)

    assert service.check_launch_config(config.id, "max") is config
    assert service.check_launch_config(config.id, None) is config
    with pytest.raises(UserInputRejectedError) as raised:
        service.check_launch_config(config.id, "medium")
    assert raised.value.code == "REASONING_EFFORT_UNSUPPORTED"
