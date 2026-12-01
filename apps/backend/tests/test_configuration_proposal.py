# ruff: noqa: F811 - ``derived`` 夹具从 test_reporting 导入后作参数
"""配置提议：Agent 读配置、提议，用户在卡片上应用（含密钥槽）、放弃、还原；结局回到模型。

真实 actor、ReAct、工具检索与执行、提议服务与传输层命令、隔离的系统 ``.cosir``；模型是按输入路由的确定性
替身。验证这条能力成立的几件事：

- 读到的配置没有密钥原文；提议当场返回、什么都不写；
- 应用写入勾选的各项与密钥，留还原点，并以一条用户输入把逐项结局交给模型（密钥不在里面）；
- 提议后目标被别处改过的项判为过期、不覆盖；密钥没填整体拒绝、什么都不写；
- 还原把配置恢复原样并投一条通知；放弃之后不能再应用；同一目标的新提议取代旧的；
- 同一张卡的命令在 Session 闸门里排队：应用验证期间的放弃与重复应用被拒绝。
"""

import asyncio
import json

import pytest

from app.assistant_transport.request import ApplyConfigurationRequest
from app.assistant_transport.request.configuration_proposal_request import ProposalItemSelection
from app.models.errors.input_errors import UserInputRejectedError
from app.models.session.session_command_errors import SessionCommandConflictError
from app.service import depends
from app.service.configuration.environment.configuration_service import (
    EnvironmentConfigurationService,
)
from app.service.configuration.extension_scope import ExtensionScope
from app.service.configuration.instructions.global_instruction_service import (
    InstructionConfigurationService,
)
from app.service.configuration.mcp.configuration import MCPConfiguration
from app.service.configuration.proposal.configuration_proposal_service import (
    ConfigurationProposalService,
)
from tests.model_fixtures import stream_frames
from tests.test_reporting import (  # noqa: F401 - derived 是夹具
    _call,
    _runs,
    _send,
    _settle,
    _until,
    derived,
)

SECRET = "ghp_super_secret_value"  # noqa: S105 - 假密钥，验证它不出现在模型输入里
NEW_RULES = "# 团队规范\n\n- 提交前运行测试\n"


def _proposal(title: str = "接入 GitHub MCP", rules: str = NEW_RULES) -> dict:
    return {
        "title": title,
        "changes": [
            {
                "type": "mcp_server",
                "scope": "system",
                "name": "github",
                "transport": "stdio",
                "command": "npx",
                "args": ["-y", "@modelcontextprotocol/server-github"],
                "env": [{"key": "GITHUB_PERSONAL_ACCESS_TOKEN", "value": "${GITHUB_TOKEN}"}],
                "url": None,
                "headers": [],
                # 停用：应用时不去真的拉起 npx（验证路径另有 MCP 测试覆盖）。
                "enabled": False,
            },
            {"type": "document", "document": "global_instructions", "content": rules},
            {"type": "environment", "key": "DEFAULT_LANGUAGE", "value": "en"},
        ],
        "secrets": [
            {
                "id": "github_token",
                "label": "GitHub 个人访问令牌",
                "hint": "需要 repo 权限",
                "help_url": "https://github.com/settings/tokens",
                "variable": "GITHUB_TOKEN",
            }
        ],
    }


class _ConfiguringModel:
    """先加载配置工具、读配置，再提议；收到应用结局后答复。把每次请求的输入都记下，供断言模型看到了什么。"""

    def __init__(self, proposals: list[dict]) -> None:
        self.proposals = proposals
        self.seen: list[str] = []
        self.child_gate = asyncio.Event()  # 夹具收尾时会放行它（这里没有子会话）

    async def stream(self, messages, *, tools):
        self.seen = [str(m.get("content")) for m in messages]
        tools_done = [m for m in messages if m["role"] == "tool"]
        inputs = [str(m.get("content")) for m in messages if m["role"] == "user"]
        if any("<configuration_applied" in text for text in inputs[-1:]):
            frames = stream_frames([{"content": "saw applied"}])
        elif not tools_done:
            call = _call(
                "call-search",
                "tool_search",
                {"query": "select:read_configuration,propose_configuration"},
            )
            frames = stream_frames([{"tool_calls": [call]}], finish_reason="tool_calls")
        elif len(tools_done) == 1:
            call = _call("call-read", "read_configuration", {"domains": None})
            frames = stream_frames([{"tool_calls": [call]}], finish_reason="tool_calls")
        elif len(tools_done) - 2 < len(self.proposals):
            index = len(tools_done) - 2
            call = _call(f"call-propose-{index}", "propose_configuration", self.proposals[index])
            frames = stream_frames([{"tool_calls": [call]}], finish_reason="tool_calls")
        else:
            frames = stream_frames([{"content": "proposed"}])
        for frame in frames:
            yield frame

    async def close(self):
        pass


async def _proposed(derived, *proposals: dict) -> _ConfiguringModel:
    model = _ConfiguringModel(list(proposals or [_proposal()]))
    derived.model = model
    _send(derived.parent.id, derived.model_config.id, "帮我接上 GitHub")
    await _until(
        derived.parent.id,
        lambda: _runs(derived.parent.id)
        and _runs(derived.parent.id)[-1].final_output == "proposed",
    )
    await _settle(derived.parent.id)
    return model


def _row(session_id: int, call_id: str):
    return next(
        r
        for r in depends.get_session_context_crud().get(session_id)
        if r.message.get("tool_call_id") == call_id
    )


def _apply_request(
    derived, ids: list[str], secrets: dict[str, str] | None = None
) -> ApplyConfigurationRequest:
    return ApplyConfigurationRequest(
        items=[ProposalItemSelection(id=item_id) for item_id in ids],
        secrets=secrets or {},
        modelConfigId=derived.model_config.id,
    )


def _transport():
    return depends.get_assistant_transport_service()


def _system_mcp() -> list:
    return MCPConfiguration.read(ExtensionScope.system()).servers


def test_system_cosir_is_the_test_directory(tmp_path):
    """守住隔离：系统 ``.env``、全局 AGENTS.md 与还原点都在用例临时目录，不会写到开发者本机。"""
    from app.service.configuration.proposal.restore_points import RestorePoints

    assert EnvironmentConfigurationService().env_file.is_relative_to(tmp_path)
    assert InstructionConfigurationService().read().path.is_relative_to(tmp_path)
    assert RestorePoints._root().is_relative_to(tmp_path)


async def test_reading_shows_no_secrets_and_proposing_writes_nothing(derived):
    EnvironmentConfigurationService().set_user_variables({"EXISTING_TOKEN": SECRET})
    await _proposed(derived)

    read = _row(derived.parent.id, "call-read")
    view = json.loads(str(read.message["content"]))
    assert SECRET not in json.dumps(view)
    assert "EXISTING_TOKEN" in view["environment"]["secret_variables"]
    assert view["read_only"]["terminal_permission_mode"] in {"request_approval", "full_access"}
    assert all(connection["api_key"] in {"configured", "missing"} for connection in view["models"])

    row = _row(derived.parent.id, "call-propose-0")
    proposal = row.metadata.facts.configuration_proposal
    assert [item.type for item in proposal.items] == ["mcp_server", "document", "environment"]
    display = row.metadata.display_data
    assert display["kind"] == "configuration-proposal"
    assert "before_fingerprint" not in json.dumps(display)
    assert display["secrets"][0]["configured"] is False
    assert display["items"][1]["payload"]["added"] == 3
    # 提议什么都不写。
    assert _system_mcp() == []
    assert InstructionConfigurationService().read().content != NEW_RULES


async def test_applying_writes_items_and_secrets_and_tells_the_model(derived):
    model = await _proposed(derived)

    with pytest.raises(UserInputRejectedError) as missing:
        await _transport().apply_configuration(
            derived.parent.id, "call-propose-0", _apply_request(derived, ["i1", "i2", "i3"])
        )
    assert (
        missing.value.code == "CONFIGURATION_INVALID"
        and "GitHub 个人访问令牌" in missing.value.message
    )
    assert _system_mcp() == []  # 整体拒绝：什么都没写

    await _transport().apply_configuration(
        derived.parent.id,
        "call-propose-0",
        _apply_request(derived, ["i1", "i2", "i3"], {"github_token": SECRET}),
    )
    [server] = _system_mcp()
    assert server.name == "github" and server.env == {
        "GITHUB_PERSONAL_ACCESS_TOKEN": "${GITHUB_TOKEN}"
    }
    assert InstructionConfigurationService().read().content == NEW_RULES
    environment = EnvironmentConfigurationService()
    assert environment.disk_value("GITHUB_TOKEN") == SECRET
    assert environment.disk_value("DEFAULT_LANGUAGE") == "en"

    outcome = _row(derived.parent.id, "call-propose-0").metadata.configuration_outcome
    assert outcome.state == "applied" and outcome.restorable
    assert [o.result for o in outcome.items] == ["applied", "applied", "applied"]

    await _until(
        derived.parent.id, lambda: _runs(derived.parent.id)[-1].final_output == "saw applied"
    )
    await _settle(derived.parent.id)
    applied = [text for text in model.seen if "<configuration_applied" in text]
    assert applied and SECRET not in "\n".join(model.seen)
    assert "mcp_server github (system): applied" in applied[-1]
    state = depends.get_conversation_state_service().get_state(derived.parent.id)
    [message] = [m for m in state["messages"] if "configurationApplied" in m]
    assert message["configurationApplied"] == {
        "toolCallId": "call-propose-0",
        "title": "接入 GitHub MCP",
        "applied": 3,
        "failed": 0,
        "needsLogin": 0,
    }
    part = next(
        p
        for m in state["messages"]
        for p in m["parts"]
        if p.get("type") == "tool-call" and p.get("toolCallId") == "call-propose-0"
    )
    assert part["configurationOutcome"]["state"] == "applied"

    # 应用过的提议不能再应用。
    with pytest.raises(SessionCommandConflictError):
        await _transport().apply_configuration(
            derived.parent.id,
            "call-propose-0",
            _apply_request(derived, ["i2"], {"github_token": SECRET}),
        )


async def test_a_target_changed_after_the_proposal_is_stale_and_left_alone(derived):
    await _proposed(derived)
    InstructionConfigurationService().update(
        "someone else edited this\n",
        base_revision=InstructionConfigurationService().read().revision,
    )

    await _transport().apply_configuration(
        derived.parent.id, "call-propose-0", _apply_request(derived, ["i2", "i3"])
    )
    outcome = _row(derived.parent.id, "call-propose-0").metadata.configuration_outcome
    by_id = {o.id: o for o in outcome.items}
    assert by_id["i2"].result == "stale"
    assert by_id["i3"].result == "applied"
    assert by_id["i1"].result == "skipped"
    assert InstructionConfigurationService().read().content == "someone else edited this\n"


async def test_restoring_puts_configuration_back_and_notifies_the_model(derived):
    await _proposed(derived)
    before_rules = InstructionConfigurationService().read().content
    await _transport().apply_configuration(
        derived.parent.id,
        "call-propose-0",
        _apply_request(derived, ["i1", "i2"], {"github_token": SECRET}),
    )
    await _settle(derived.parent.id)

    await _transport().restore_configuration(derived.parent.id, "call-propose-0")
    assert _system_mcp() == []
    assert InstructionConfigurationService().read().content == before_rules
    assert EnvironmentConfigurationService().disk_value("GITHUB_TOKEN") is None
    outcome = _row(derived.parent.id, "call-propose-0").metadata.configuration_outcome
    assert outcome.state == "restored" and not outcome.restorable
    pending = depends.get_session_message_queue().pending_nowait(derived.parent.id)
    assert any(
        getattr(m.body, "notice_kind", None) == "configuration_proposal_settled" for m in pending
    )
    with pytest.raises(SessionCommandConflictError):
        await _transport().restore_configuration(derived.parent.id, "call-propose-0")


async def test_dismissing_blocks_applying_and_a_newer_proposal_supersedes_the_old_one(derived):
    await _proposed(derived, _proposal("第一次"), _proposal("第二次", rules="# v2\n"))
    first = _row(derived.parent.id, "call-propose-0").metadata.configuration_outcome
    assert first is not None and first.state == "superseded"
    assert _row(derived.parent.id, "call-propose-1").metadata.configuration_outcome is None

    await _transport().dismiss_configuration(derived.parent.id, "call-propose-1")
    await _transport().dismiss_configuration(
        derived.parent.id, "call-propose-1"
    )  # 重复放弃是同一个结果
    with pytest.raises(SessionCommandConflictError):
        await _transport().apply_configuration(
            derived.parent.id,
            "call-propose-1",
            _apply_request(derived, ["i2"], {"github_token": SECRET}),
        )
    assert InstructionConfigurationService().read().content != "# v2\n"


async def test_dismissing_or_applying_again_during_verification_waits_and_is_refused(
    derived, monkeypatch
):
    """应用到写结局之间（验证要联网、很慢）再点一次应用或放弃：排在同一个 Session 闸门后面，看到已有结局即被拒绝，
    不会把已写进本机的配置记成「放弃」，也不会写第二遍。"""

    await _proposed(derived)
    verifying, release = asyncio.Event(), asyncio.Event()

    async def slow_verify(target, after):
        verifying.set()
        await release.wait()
        return None, None

    monkeypatch.setattr(ConfigurationProposalService, "_verify", staticmethod(slow_verify))
    request = _apply_request(derived, ["i2"])
    applying = asyncio.create_task(
        _transport().apply_configuration(derived.parent.id, "call-propose-0", request)
    )
    await verifying.wait()
    dismissing = asyncio.create_task(
        _transport().dismiss_configuration(derived.parent.id, "call-propose-0")
    )
    again = asyncio.create_task(
        _transport().apply_configuration(derived.parent.id, "call-propose-0", request)
    )
    await asyncio.sleep(0.1)
    try:
        assert not dismissing.done() and not again.done()  # 在闸门外等着，没有抢先写结局
    finally:
        release.set()  # 断言失败也放行验证，测试不挂住
    await applying
    for late in (dismissing, again):
        with pytest.raises(SessionCommandConflictError):
            await late
    outcome = _row(derived.parent.id, "call-propose-0").metadata.configuration_outcome
    assert outcome.state == "applied"
    assert InstructionConfigurationService().read().content == NEW_RULES


async def test_an_invalid_proposal_is_refused_to_the_model(derived):
    bad = _proposal()
    bad["changes"] = [{"type": "environment", "key": "FIRECRAWL_API_KEY", "value": "leaked"}]
    bad["secrets"] = []
    await _proposed(derived, bad)
    row = _row(derived.parent.id, "call-propose-0")
    assert row.metadata.status == "failed"
    assert "只能声明成密钥槽" in str(row.message["content"])
    assert row.metadata.facts is None
