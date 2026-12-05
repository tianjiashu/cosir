"""session_send 的发起配置来源：委派子 Agent 按 profile 授权重算，Agent 分叉沿用自己的 Run。"""

from contextlib import nullcontext
from pathlib import Path
from types import SimpleNamespace

import pytest

from app.common.config import configuration
from app.core.agents.agent_profile import AgentProfileType
from app.core.tool.schemas import ToolExecutionContext
from app.core.tool.session_management import addressing, session_send
from app.core.workflow.dispatch_policy import Deliver


@pytest.fixture(autouse=True)
def _addressing_uses_the_patched_service(monkeypatch: pytest.MonkeyPatch) -> None:
    """寻址规则在 ``addressing``：让它跟着用例给 ``session_send`` 换上的假服务走。"""
    monkeypatch.setattr(
        addressing, "get_session_service", lambda: session_send.get_session_service()
    )


@pytest.fixture(autouse=True)
def target_space(monkeypatch):
    monkeypatch.setattr(
        session_send.session_runtime_spaces,
        "get_or_create",
        lambda _: SimpleNamespace(
            operation=nullcontext, actor=SimpleNamespace(preview=lambda _message_id: Deliver([]))
        ),
    )


@pytest.mark.asyncio
async def test_session_send_rejects_main_profile_before_creating_run(
    monkeypatch: pytest.MonkeyPatch,
    tmp_path: Path,
) -> None:
    """历史 child Session 若绑定主 Agent，follow-up 入口不得创建新 Run。"""

    class _SessionService:
        def derivation_root_id(self, _session_id: int) -> int:
            return 7

        def get_session(self, session_id: int) -> SimpleNamespace:
            return SimpleNamespace(
                id=session_id,
                title="子会话",
                derived_by=lambda session_id: session_id == 7,
                session_type="delegated",
                deriver_session_id=7,
                workspace_id=3,
                current_run_id=11,
                # 按子 Agent 配置建的委派：没有复制来源（带上下文的委派才沿用自己的 Run）。
                extra=SimpleNamespace(fork=None),
            )

    class _WorkspaceService:
        def get_workspace(self, _workspace_id: int) -> SimpleNamespace:
            return SimpleNamespace(id=3, root_path=str(tmp_path))

    class _RunService:
        def require_current_run(self, _session_id: int) -> SimpleNamespace:
            return SimpleNamespace(
                id=11, status="completed", agent_id="main_agent", model_config_id="test/m1"
            )

    session_service = _SessionService()
    run_service = _RunService()
    monkeypatch.setattr(session_send, "get_session_service", lambda: session_service)
    monkeypatch.setattr(session_send, "get_workspace_service", _WorkspaceService)
    session_service.require_current_run = run_service.require_current_run
    # 非 CHILD profile 在开 Run 之前就被拒绝，调度入口不得被触达。
    monkeypatch.setattr(
        session_send.session_runtime_spaces, "enqueue", lambda *_a, **_k: pytest.fail("enqueued")
    )
    base_registry = configuration.build_agent_registry()
    assert base_registry.resolve("system", "main_agent").agent_type is AgentProfileType.MAIN
    monkeypatch.setattr(configuration, "get_agent_registry", lambda: base_registry)

    tool = session_send.SessionSendTool()
    context = ToolExecutionContext(
        step_id="step-1",
        session_id=7,
        workspace_id=3,
        workspace_root=tmp_path,
        run_id=12, turn=1,
        event_loop=SimpleNamespace(is_closed=lambda: False),  # type: ignore[arg-type]
    )

    result = tool.execute(11, "Continue this task.", execution_context=context)

    assert result.status == "error"
    assert "no longer available" in result.content


def test_session_send_to_a_context_copy_reuses_its_own_launch_without_profiles(
    monkeypatch: pytest.MonkeyPatch,
    tmp_path: Path,
) -> None:
    """带上下文的委派不换身份：新 Run 沿用它当前 Run 的发起配置，不按子 Agent profile 解析。"""

    fork_session = SimpleNamespace(
        id=41,
        title="前端部分",
        derived_by=lambda session_id: session_id == 7,
        session_type="delegated",
        deriver_session_id=7,
        workspace_id=3,
        current_run_id=11,
        # 有复制来源：它是发起方的副本，没有子 Agent 配置可解析。
        extra=SimpleNamespace(fork=object()),
    )
    parent_session = SimpleNamespace(id=7, title="主对话", session_type="user", workspace_id=3)
    monkeypatch.setattr(
        session_send,
        "get_session_service",
        lambda: SimpleNamespace(
            get_session=lambda session_id: fork_session if session_id == 41 else parent_session,
            require_current_run=lambda _: run,
            derivation_root_id=lambda _id: 7,
        ),
    )
    monkeypatch.setattr(session_send, "get_workspace_service", lambda: None)
    run = SimpleNamespace(
        id=11,
        status="completed",
        agent_id="main_agent",
        model_config_id="test/m3",
        reasoning_effort="high",
        terminal_permission_mode="request_approval",
    )
    monkeypatch.setattr(
        configuration, "get_agent_registry", lambda: pytest.fail("resolved a child profile")
    )
    prepared: list[dict] = []
    monkeypatch.setattr(
        session_send,
        "prepare_agent_message",
        lambda text, **kwargs: prepared.append(kwargs) or "agent-message",
    )
    enqueued: list[tuple[int, str]] = []
    monkeypatch.setattr(
        session_send.session_runtime_spaces,
        "enqueue",
        lambda session_id, message: enqueued.append((session_id, message)) or len(enqueued),
    )

    context = ToolExecutionContext(
        step_id="step-1",
        session_id=7,
        workspace_id=3,
        workspace_root=tmp_path,
        run_id=12, turn=1,
        event_loop=SimpleNamespace(is_closed=lambda: False),  # type: ignore[arg-type]
    )

    result = session_send.SessionSendTool().execute(41, "再补个测试", execution_context=context)

    assert result.status == "success"
    [kwargs] = prepared
    assert (kwargs["launch"].agent_id, kwargs["launch"].model_config_id) == ("main_agent", "test/m3")
    assert kwargs["launch"].reasoning_effort == "high"
    assert enqueued == [(41, "agent-message")]
