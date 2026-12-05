"""delegate_task 带上下文（``context="fork"``）的工具编排。

沿用父 Run 的发起配置、以 Agent 消息投递、可写根收窄与冲突收口。

复制本身（切分点、隐藏副本历史、交接通知同一事务）见 ``test_session_fork.py``；真实链路（前缀逐字节相同、
只读、汇报）见 ``test_delegate_with_context.py``；这里只用替身验证工具的编排。
"""

from __future__ import annotations

from importlib import import_module
from pathlib import Path
from types import SimpleNamespace
from typing import Any

import pytest

from app.common.config.settings import Settings
from app.core.tool.multi_agent.args.delegate_task_args import DelegateTaskArgs
from app.core.tool.schemas import ToolExecutionContext
from app.models.session.session_extra import SessionExtra, SessionFork, SessionForkLaunch
from app.models.session.session_fork_errors import SessionForkConflictError
from app.session_runtime import session_runtime_space_registry

delegate_task = import_module("app.core.tool.multi_agent.delegate_task")


def _context(tmp_path: Path) -> ToolExecutionContext:
    return ToolExecutionContext(
        step_id="step-1",
        session_id=7,
        workspace_id=1,
        workspace_root=tmp_path,
        run_id=70,
        event_loop=SimpleNamespace(is_closed=lambda: False),  # type: ignore[arg-type]
        tool_call_id="call-copy",
    )


def _copy_extra(writable_root: str | None) -> SessionExtra:
    """副本的附属数据：复制来源里冻结着发起这次调用的 Run 的配置。"""
    return SessionExtra(
        fork=SessionFork(
            source_session_id=7,
            source_title="主对话",
            initial_launch=SessionForkLaunch(
                agent_id="main_agent", model_config_id="test/m3", reasoning_effort="high"
            ),
        ),
        deriving_call_id="call-copy",
        writable_root=writable_root,
    )


@pytest.fixture
def env(monkeypatch: pytest.MonkeyPatch) -> SimpleNamespace:
    monkeypatch.setattr(Settings, "AGENT_MAX_DERIVATION_DEPTH", 2)
    state = SimpleNamespace(
        parent_depth=0, parent_root=None, copied=[], created=[], prepared=[], enqueued=[], conflict=None
    )

    def delegate_with_context(source_id: int, **kwargs: Any):
        if state.conflict is not None:
            raise state.conflict
        state.copied.append({"source_id": source_id, **kwargs})
        return SimpleNamespace(
            id=41, extra=_copy_extra(kwargs["narrowed_root"] or state.parent_root)
        )

    def create_session(**kwargs: Any):
        state.created.append(kwargs)
        raise AssertionError("带上下文的委派不按子 Agent 配置新建")

    monkeypatch.setattr(
        delegate_task,
        "get_session_service",
        lambda: SimpleNamespace(
            get_session=lambda session_id: SimpleNamespace(
                id=session_id,
                title="主对话",
                derivation_depth=state.parent_depth,
                extra=SessionExtra(writable_root=state.parent_root),
            ),
            delegate_with_context=delegate_with_context,
            create_session=create_session,
        ),
    )
    monkeypatch.setattr(delegate_task, "get_run_ledger", lambda: object())

    def prepare(text: str, **kwargs: Any) -> str:
        state.prepared.append({"text": text, **kwargs})
        return "agent-message"

    monkeypatch.setattr(delegate_task, "prepare_agent_message", prepare)
    monkeypatch.setattr(
        session_runtime_space_registry.session_runtime_spaces,
        "enqueue",
        lambda session_id, message: state.enqueued.append((session_id, message)),
    )
    return state


def _delegate(tmp_path: Path, writable_root: str | None = None):
    return delegate_task.DelegateTaskTool().execute(
        context="fork",
        agent_name="前端部分",
        message="只做前端",
        writable_root=writable_root,
        execution_context=_context(tmp_path),
    )


def test_a_context_copy_keeps_the_parents_identity_and_completes_once_assigned(env, tmp_path) -> None:
    """带上下文的委派是编排：建好副本、投递完任务说明就完成，不登记后台等待（结论由派生汇报交回）。"""
    observation = _delegate(tmp_path)

    assert observation.status == "success" and observation.background is None
    assert '"status":"started"' in (observation.content or "")
    assert '"context":"fork"' in (observation.content or "")
    assert "child_agent_id" not in (observation.content or "")
    # 副本没有子 Agent 配置可展示。
    assert observation.display_data == {
        "kind": "delegation-result",
        "title": "前端部分",
        "child_session_id": 41,
    }
    assert env.created == []
    [copied] = env.copied
    assert copied == {
        "source_id": 7,
        "run_id": 70,
        "tool_call_id": "call-copy",
        "title": "前端部分",
        "derivation_depth": 1,
        "terminal_permission_mode": "request_approval",
        "narrowed_root": None,
    }
    # 副本不换身份：Agent、模型与推理强度都沿用发起它的 Run；任务说明以发起方的 Agent 消息投递。
    [prepared] = env.prepared
    assert prepared["text"] == "只做前端"
    assert prepared["source"].session_id == 7 and prepared["source"].from_deriver is True
    assert (prepared["launch"].agent_id, prepared["launch"].model_config_id) == ("main_agent", "test/m3")
    assert prepared["launch"].reasoning_effort == "high"
    # 工具只投递任务说明；交接通知由复制层随副本在同一事务里写入（见 ``test_session_fork``）。
    assert env.enqueued == [(41, "agent-message")]


def test_a_context_copy_narrows_or_inherits_the_writable_root(env, tmp_path) -> None:
    """可写根只能收窄：给出时按来源校验后交给复制层，不给即继承。

    范围写进交接通知归复制层，见 ``test_session_fork``。
    """
    (tmp_path / "pkg" / "web").mkdir(parents=True)
    (tmp_path / "docs").mkdir()
    env.parent_root = "pkg"

    narrowed = _delegate(tmp_path, "pkg/web")
    assert env.copied[-1]["narrowed_root"] == "pkg/web"
    assert narrowed.display_data["writable_root"] == "pkg/web"

    inherited = _delegate(tmp_path)
    assert env.copied[-1]["narrowed_root"] is None
    assert inherited.display_data["writable_root"] == "pkg"

    widened = _delegate(tmp_path, "docs")
    assert widened.status == "error" and "only be narrowed" in (widened.content or "")
    assert len(env.copied) == 2


@pytest.mark.parametrize(
    "retryable, advice", [(True, "Retry in a moment."), (False, 'Use context "fresh" instead.')]
)
def test_copy_conflicts_become_tool_errors(env, tmp_path, retryable, advice) -> None:
    env.conflict = SessionForkConflictError("WORKSPACE_BUSY", "workspace is busy", retryable=retryable)
    observation = _delegate(tmp_path)

    assert observation.status == "error"
    assert advice in (observation.content or "")
    assert observation.display_data == {"status_hint": "委派失败"}
    assert env.enqueued == []


def test_args_pair_the_child_agent_with_a_fresh_context() -> None:
    """身份二选一：``fresh`` 要挑子 Agent，``fork`` 是自己的副本、不能再挑。"""
    from pydantic import ValidationError

    DelegateTaskArgs(context="fork", agent_name="前端", message="做前端")
    DelegateTaskArgs(child_agent_id="general-purpose", agent_name="前端", message="做前端")
    with pytest.raises(ValidationError):
        DelegateTaskArgs(context="fork", child_agent_id="general-purpose", agent_name="x", message="y")
    with pytest.raises(ValidationError):
        DelegateTaskArgs(agent_name="x", message="y")


def test_assignment_description_matches_the_inherited_boundary():
    """副本带着到这次调用为止的对话（含当前回合）：参数描述不再要求复述，只要求说清它那一份工作。"""
    context = DelegateTaskArgs.model_fields["context"].description or ""
    assert "up to this call, including the current turn" in context
    message = DelegateTaskArgs.model_fields["message"].description or ""
    assert 'With "fork" the child already sees this conversation, so do not repeat it' in message
