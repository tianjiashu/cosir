# ruff: noqa: F811 - ``derived`` 夹具从 test_reporting 导入后作参数
"""配置提议：Agent 读配置、提议，用户在卡片上应用（含密钥槽）、放弃；结局回到模型。

真实 actor、ReAct、工具检索与执行、提议服务与传输层命令、隔离的系统 ``.cosir``；模型是按输入路由的确定性
替身。验证这条能力成立的几件事：

- 读到的配置没有密钥原文；提议当场返回、什么都不写；
- 应用写入勾选的各项与密钥，不留原值，并以一条用户输入把逐项结局交给模型（密钥不在里面）；
- 提议后目标被别处改过的项判为过期、不覆盖；密钥没填整体拒绝、什么都不写；
- 放弃之后不能再应用；同一目标的新提议取代旧的；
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
from app.common.path.system_cosir import system_cosir_dir
from tests.model_fixtures import stream_frames
from tests.test_reporting import (
    _call,
    _runs,
    _send,
    _settle,
    _until,
    derived,
)

SECRET = "ghp_super_secret_value"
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
    """守住隔离：系统 ``.env`` 与全局 AGENTS.md 都在用例临时目录，不会写到开发者本机。"""

    assert EnvironmentConfigurationService().env_file.is_relative_to(tmp_path)
    assert InstructionConfigurationService().read().path.is_relative_to(tmp_path)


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
    assert display["items"][1]["preview"]["added"] == 3
    assert display["items"][0]["secret_slots"] == ["github_token"]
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
    assert outcome.state == "applied"
    # 没有一键还原：应用不再把原值（可能含密钥）落盘到系统 .cosir。
    assert not (system_cosir_dir() / "config" / "restore_points").exists()
    assert [o.result for o in outcome.items] == ["applied", "applied", "applied"]

    await _until(
        derived.parent.id, lambda: _runs(derived.parent.id)[-1].final_output == "saw applied"
    )
    await _settle(derived.parent.id)
    applied = [text for text in model.seen if "<configuration_applied" in text]
    assert applied and SECRET not in "\n".join(model.seen)
    # 按编号指代、不回显模型写的标题与目标名（应用消息以用户输入交给模型）。
    assert '<configuration_applied tool_call_id="call-propose-0">' in applied[-1]
    assert "- i1 (mcp_server): applied" in applied[-1] and "接入 GitHub MCP" not in applied[-1]
    # 应用消息只给模型：结局由卡片显示，实时投影与冷重建都不画这条用户消息。
    states = depends.get_conversation_state_service()
    for shown in (states.get_state(derived.parent.id), states._rebuild(derived.parent.id)):
        assert not any(
            "configuration_applied" in part.get("text", "")
            for m in shown["messages"]
            if m["role"] == "user"
            for part in m["parts"]
        )
    state = states.get_state(derived.parent.id)
    part = next(
        p
        for m in state["messages"]
        for p in m["parts"]
        if p.get("type") == "tool-call" and p.get("toolCallId") == "call-propose-0"
    )
    assert part["configurationOutcome"]["state"] == "applied"
    assert "restorable" not in part["configurationOutcome"]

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


# ── 条目身份固定、预览与业务分开、密钥只写用得到的（审查缺陷的回归） ─────────────────


def _selection(item_id: str, payload: dict | None = None) -> ProposalItemSelection:
    return ProposalItemSelection(id=item_id, payload=payload)


def _request(derived, items, secrets=None) -> ApplyConfigurationRequest:
    return ApplyConfigurationRequest(
        items=items, secrets=secrets or {}, modelConfigId=derived.model_config.id
    )


def _item(derived, index: int = 0):
    row = _row(derived.parent.id, "call-propose-0")
    return row.metadata.facts.configuration_proposal.items[index]


def _outcome(derived):
    return _row(derived.parent.id, "call-propose-0").metadata.configuration_outcome


def _agent_change(agent_id: str = "reviewer", description: str = "Agent 原文") -> dict:
    return {
        "type": "agent",
        "scope": "system",
        "agent_id": agent_id,
        "role": "Reviewer",
        "description": description,
        "system_prompt": "Review code.",
        "allowed_tool_groups": ["文件读取工具"],
        "max_steps": None,
        "model_config_id": None,
    }


async def test_renaming_an_item_is_refused_without_writing_anything(derived):
    """身份在提议时定下：改 MCP 名、子 Agent id、环境键都判这一项失败，不写、也不误报「被别人改过」。"""
    from app.service.configuration.agents.configuration_service import (
        AgentConfigurationService,
    )

    change = _proposal()["changes"]
    await _proposed(
        derived,
        {"title": "三项", "changes": [change[0], _agent_change(), change[2]], "secrets": []},
    )
    mcp, agent, env = (_item(derived, i) for i in range(3))
    await _transport().apply_configuration(
        derived.parent.id,
        "call-propose-0",
        _request(
            derived,
            [
                _selection("i1", {**mcp.payload, "config": {**mcp.payload["config"], "name": "x"}}),
                _selection("i2", {**agent.payload, "agent_id": "reviewer-2"}),
                _selection("i3", {"key": "FIRECRAWL_API_URL", "after": "http://elsewhere"}),
            ],
        ),
    )
    outcome = _outcome(derived)
    assert [o.result for o in outcome.items] == ["failed", "failed", "failed"]
    assert all("不能改名" in (o.message or "") for o in outcome.items)
    assert _system_mcp() == []
    ids = [e.configuration.agent_id for e in AgentConfigurationService().list_entries()]
    assert "reviewer" not in ids and "reviewer-2" not in ids
    assert EnvironmentConfigurationService().disk_value("FIRECRAWL_API_URL") is None


async def test_edits_to_any_business_field_are_reported_to_the_model(derived):
    model = await _proposed(derived, {"title": "评审", "changes": [_agent_change()], "secrets": []})
    agent = _item(derived)
    await _transport().apply_configuration(
        derived.parent.id,
        "call-propose-0",
        _request(derived, [_selection("i1", {**agent.payload, "description": "用户改写"})]),
    )
    assert _outcome(derived).items[0].edited_fields == ("description",)
    await _until(
        derived.parent.id, lambda: _runs(derived.parent.id)[-1].final_output == "saw applied"
    )
    await _settle(derived.parent.id)
    applied = [t for t in model.seen if "<configuration_applied" in t][-1]
    assert "applied_edited [user edited: description]" in applied


async def test_a_secret_is_written_only_for_items_that_are_written(derived):
    from app.service.configuration.mcp.configuration import MCPServerConfig
    from app.service.configuration.mcp.configuration_service import (
        MCPConfigurationService,
    )

    await _proposed(derived)
    # 提议之后用户自己在配置页建了 github：MCP 项过期，令牌就不该写。
    MCPConfigurationService(workspace_root=None).create(
        MCPServerConfig.model_validate(
            {"name": "github", "transport": "stdio", "command": "mine", "enabled": False}
        )
    )
    await _transport().apply_configuration(
        derived.parent.id,
        "call-propose-0",
        _request(derived, [_selection("i1")], {"github_token": SECRET}),
    )
    outcome = _outcome(derived)
    assert outcome.items[0].result == "stale"
    assert EnvironmentConfigurationService().disk_value("GITHUB_TOKEN") is None


async def test_only_secrets_an_item_really_references_are_required(derived):
    """引用按 MCP 连接时的同一口径：``${GITHUB_TOKEN_RO}`` 不算引用 GITHUB_TOKEN，文档正文里的 ``${…}`` 不是引用。"""
    ro = {
        **_proposal()["changes"][0],
        "name": "github-ro",
        "env": [{"key": "GITHUB_PERSONAL_ACCESS_TOKEN", "value": "${GITHUB_TOKEN_RO}"}],
    }
    slots = [
        {
            "id": "rw",
            "label": "读写令牌",
            "hint": None,
            "help_url": None,
            "variable": "GITHUB_TOKEN",
        },
        {
            "id": "ro",
            "label": "只读令牌",
            "hint": None,
            "help_url": None,
            "variable": "GITHUB_TOKEN_RO",
        },
    ]
    doc = {
        "type": "document",
        "document": "global_instructions",
        "content": "令牌在 ${GITHUB_TOKEN}\n",
    }
    await _proposed(derived, {"title": "两个令牌", "changes": [ro, doc], "secrets": slots})
    assert _item(derived, 0).secret_slots == ("ro",) and _item(derived, 1).secret_slots == ()
    await _transport().apply_configuration(
        derived.parent.id,
        "call-propose-0",
        _request(derived, [_selection("i1"), _selection("i2")], {"ro": "ro-value"}),
    )
    assert [o.result for o in _outcome(derived).items] == ["applied", "applied"]
    environment = EnvironmentConfigurationService()
    assert environment.disk_value("GITHUB_TOKEN_RO") == "ro-value"
    assert environment.disk_value("GITHUB_TOKEN") is None
