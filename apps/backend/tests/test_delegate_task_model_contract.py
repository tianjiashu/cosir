"""delegate_task 的工具定义与目录授权输入契约测试。

工具定义不再按 workspace 做 Run 级投影（既无候选 ``enum`` 也不列举 ID 清单）：子 Agent 目录由
系统提示词的工具能力目录层下发，目标合法性由 handler 执行期解析 Registry 裁决。
"""

import json
import logging
from importlib import import_module
from pathlib import Path

import pytest

from app.common.config import configuration
from app.core.tool.multi_agent.args.delegate_task_args import DelegateTaskArgs
from app.core.tool.schemas import ToolExecutionContext
from app.core.tool.schemas.tool_definition import ToolDefinition

delegate_task = import_module("app.core.tool.multi_agent.delegate_task")


def _model_payload(definition: ToolDefinition) -> dict:
    """取出工具定义投影给模型的 name/description/parameters。"""

    return definition.to_model_tool_definition()


def _child_agent_id_property(payload: dict) -> dict:
    """取出 child_agent_id 的参数 schema。"""

    return payload["parameters"]["properties"]["child_agent_id"]


@pytest.fixture
def base_delegate_definition(monkeypatch) -> ToolDefinition:
    """构造不含进程级候选的 delegate_task 基础定义。"""

    monkeypatch.setattr(delegate_task, "get_session_service", lambda: object())
    monkeypatch.setattr(delegate_task, "get_run_ledger", lambda: object())
    definition = delegate_task.build_delegate_task_definition()
    assert definition is not None
    return definition


def _write_workspace_agent(workspace: Path, agent_id: str) -> None:
    """写入测试用 workspace 子 Agent 配置。"""

    directory = workspace / ".cosir" / "agents"
    directory.mkdir(parents=True, exist_ok=True)
    (directory / f"{agent_id}.json").write_text(
        json.dumps(
            {
                "agent_id": agent_id,
                "role": agent_id,
                "description": f"Workspace agent {agent_id}",
                "system_prompt": f"Prompt for {agent_id}",
                "allowed_tools": ["read_file"],
            }
        ),
        encoding="utf-8",
    )


def test_base_delegate_definition_does_not_freeze_candidates(
    base_delegate_definition: ToolDefinition,
) -> None:
    """工具定义只保留结构 schema：不固化候选、不列举 ID、描述不含子 Agent 目录。"""

    payload = _model_payload(base_delegate_definition)
    child_property = _child_agent_id_property(payload)

    assert "Available child agents" not in payload["description"]
    assert "enum" not in child_property
    assert "{ids}" not in child_property["description"]


def test_workspace_profiles_do_not_cross_workspace_boundaries(
    tmp_path: Path,
) -> None:
    """不同 workspace 的配置型子 Agent 不会进入彼此有效目录。"""

    system_registry = configuration.build_agent_registry()
    workspace_a = tmp_path / "workspace-a"
    workspace_b = tmp_path / "workspace-b"
    workspace_a.mkdir()
    workspace_b.mkdir()
    _write_workspace_agent(workspace_a, "workspace-a-agent")
    _write_workspace_agent(workspace_b, "workspace-b-agent")

    # 装载不需要显式调用：registry 在作用域首次被读取时按 ``<workspace>/.cosir/agents`` 自行装载。
    assert system_registry.resolve(workspace_a, "workspace-a-agent") is not None
    assert system_registry.resolve(workspace_a, "workspace-b-agent") is None
    assert system_registry.resolve(workspace_b, "workspace-b-agent") is not None
    assert system_registry.resolve(workspace_b, "workspace-a-agent") is None


def test_delegate_args_only_validate_structure_and_budget() -> None:
    """候选 ID 的授权不隐式读取全局 registry，留给 handler 的 Run 快照校验。"""

    args = DelegateTaskArgs(
        child_agent_id="not-in-global-registry",
        agent_name="Scope",
        message="Perform the requested scoped task.",
    )

    assert args.child_agent_id == "not-in-global-registry"
    assert "enum" not in _child_agent_id_property(
        {"parameters": DelegateTaskArgs.model_json_schema()}
    )


@pytest.mark.parametrize("child_agent_id", ["other-workspace-only-agent", "main_agent"])
def test_delegate_handler_rejects_unavailable_or_non_child_profile_before_session_creation(
    monkeypatch: pytest.MonkeyPatch,
    tmp_path: Path,
    child_agent_id: str,
) -> None:
    """手工提交目录外 ID 或主 Agent ID 时，在创建 child Session 前拒绝。"""

    class _SessionSpy:
        def __init__(self) -> None:
            self.created = False

        def create_session(self, **_kwargs) -> None:
            self.created = True
            raise AssertionError("不应为无效 agent_id 创建 child Session")

    session_spy = _SessionSpy()
    monkeypatch.setattr(delegate_task, "get_session_service", lambda: session_spy)
    monkeypatch.setattr(delegate_task, "get_run_ledger", lambda: object())
    tool = delegate_task.DelegateTaskTool()
    registry = configuration.build_agent_registry()
    monkeypatch.setattr(configuration, "get_agent_registry", lambda: registry)
    context = ToolExecutionContext(
        step_id="step-1",
        session_id=1,
        workspace_id=1,
        workspace_root=tmp_path,
        run_id=2, turn=1,
    )

    result = tool.execute(
        child_agent_id=child_agent_id,
        agent_name="Scope",
        message="Perform this scoped task.",
        execution_context=context,
    )

    assert result.status == "error"
    assert session_spy.created is False


@pytest.mark.parametrize("parent_depth", [0, 1])
def test_delegate_writes_the_child_depth(
    monkeypatch: pytest.MonkeyPatch,
    tmp_path: Path,
    parent_depth: int,
) -> None:
    """子 Session 写成父深度 + 1；到上限时不给派生工具由 ``tools_for_session`` 决定（见其测试）。

    可写根缺省继承父 Session 的，给出时只能收窄；越出父的可写根在建 Session 之前就被拒。
    """
    from types import SimpleNamespace

    from app.models.session.session_extra import SessionExtra

    (tmp_path / "pkg" / "web").mkdir(parents=True)
    (tmp_path / "docs").mkdir()
    parent_root = "pkg"

    from app.common.config.settings import Settings

    monkeypatch.setattr(Settings, "AGENT_MAX_DERIVATION_DEPTH", 2)
    created: list[dict] = []

    class _Sessions:
        def get_session(self, session_id: int):
            return SimpleNamespace(
                id=session_id, title="父会话", derivation_depth=parent_depth,
                extra=SessionExtra(writable_root=parent_root),
            )

        def create_session(self, **kwargs):
            created.append(kwargs)
            raise RuntimeError("stop after recording the child session")

    monkeypatch.setattr(delegate_task, "get_session_service", lambda: _Sessions())
    monkeypatch.setattr(
        delegate_task,
        "get_run_ledger",
        lambda: SimpleNamespace(get_run=lambda _id: SimpleNamespace(model_config_id="test/m1")),
    )
    registry = configuration.build_agent_registry()
    monkeypatch.setattr(configuration, "get_agent_registry", lambda: registry)
    monkeypatch.setattr(
        configuration, "get_tool_registry", lambda: SimpleNamespace(get_all_definitions=list)
    )
    context = ToolExecutionContext(
        step_id="step-1",
        session_id=1,
        workspace_id=1,
        workspace_root=tmp_path,
        run_id=2, turn=1,
        event_loop=SimpleNamespace(is_closed=lambda: False),  # type: ignore[arg-type]
    )

    result = delegate_task.DelegateTaskTool().execute(
        child_agent_id="general-purpose",
        agent_name="Scope",
        message="Perform this scoped task.",
        execution_context=context,
    )

    assert result.status == "error"
    [kwargs] = created
    assert kwargs["derivation_depth"] == parent_depth + 1
    assert kwargs["extra"].writable_root == "pkg"

    def delegate_to(writable_root: str):
        return delegate_task.DelegateTaskTool().execute(
            child_agent_id="general-purpose", agent_name="Scope", message="Do it.",
            writable_root=writable_root, execution_context=context,
        )

    delegate_to("pkg/web")
    assert created[-1]["extra"].writable_root == "pkg/web"
    widened = delegate_to("docs")
    assert widened.status == "error" and "only be narrowed" in (widened.content or "")
    assert len(created) == 2


def test_workspace_config_error_is_not_silently_merged(
    tmp_path: Path,
    caplog: pytest.LogCaptureFixture,
) -> None:
    """无效 workspace 配置不得被静默合并：坏文件只被跳过并留 error 日志，不注册任何 profile。

    目录级问题（路径不是目录、符号链接越界等）同样不影响运行：装载来源记 warning 后按
    「该作用域没有配置」降级，读取方只会解析不到该 workspace 的 agent，不会让 Run 中断。
    """

    workspace = tmp_path / "workspace"
    directory = workspace / ".cosir" / "agents"
    directory.mkdir(parents=True)
    broken = directory / "broken.json"
    broken.write_text("{", encoding="utf-8")

    registry = configuration.build_agent_registry()
    with caplog.at_level(logging.ERROR):
        # 坏配置未进入 registry，也没有从 system 作用域回退出一个同名 profile。
        assert registry.resolve(workspace, "broken") is None

    records = [record for record in caplog.records if record.levelno >= logging.ERROR]
    assert any(
        record.message == "agent_profile_config_invalid" for record in records
    ), "坏配置必须写 error 日志留痕，否则「跳过」无法排查"

    # 目录级问题：配置路径是普通文件而非目录，装载降级为空并留 warning 日志，不抛异常。
    failing_workspace = tmp_path / "failing-workspace"
    (failing_workspace / ".cosir").mkdir(parents=True)
    (failing_workspace / ".cosir" / "agents").write_text("", encoding="utf-8")

    with caplog.at_level(logging.WARNING):
        assert configuration.build_agent_registry().resolve(failing_workspace, "any") is None

    assert any(
        record.message == "agent_profile_scope_load_failed" for record in caplog.records
    ), "目录级失败必须写 warning 日志留痕，否则「降级为空」无法排查"


def test_fork_accepts_an_empty_child_agent_id_as_none():
    """strict schema 下模型省略不了 child_agent_id，fork 时常填 ``""``：等于 null，不再被当成「填了」拒绝。"""
    from app.core.tool.multi_agent.args.delegate_task_args import DelegateTaskArgs

    args = DelegateTaskArgs.model_validate(
        {"context": "fork", "child_agent_id": "", "agent_name": "副本", "message": "do it", "writable_root": ""}
    )
    assert args.child_agent_id is None and args.writable_root is None
