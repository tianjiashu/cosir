"""节点 / 工作流测试用的 ``RuntimeContext`` 替身：字段名与生产类型一致，协作者是最小桩。

用例只覆盖它关心的字段（``runtime_stub(request_tools=admitting(...), run_state=...)``）；其余字段给出不会
触发真实依赖的默认值。取消判定读 ``cancelled`` 标志，用例直接改它即可；``stop_scope`` 只在进出时看这个
标志、不会打断等待，要测「信号打断等待」的用例换成真实的 ``DriveStopScope``。

生产节点直接取用进程级单例（Run 状态写入、外部消息队列、工具注册表与执行器），不经
``RuntimeContext``。本替身仍接受 ``run_state`` / ``message_queue`` / ``tool_executor`` /
``tool_definitions`` 这些覆盖项，并把它们装为对应单例（经 :data:`SINGLETONS` 打补丁，``conftest``
在每个用例结束后复原），保证节点测试不触碰真实数据库与工具装配。
"""

from __future__ import annotations

from types import SimpleNamespace
from typing import Any, Self

import pytest

from app.common.config import configuration
from app.core.tool.schemas.request_tools import RequestTools
from app.core.workflow.execution_state.react_execution_state import ReactExecutionState
from app.core.workflow.execution_state.run_mailbox import RunMailbox
from app.core.workflow.nodes.node_outcome import RunStopped
from app.models.session.session_extra import SessionExtra
from app.service import depends as service_depends
from app.core.tool.tool_placement import ToolPlacements


class _FlagStopScope:
    """``RuntimeContext.stop_scope`` 的替身：进入时与正常退出时 ``cancelled`` 为真就抛 ``RunStopped``。"""

    def __init__(self, rc: SimpleNamespace) -> None:
        self._rc = rc

    async def __aenter__(self) -> Self:
        if self._rc.cancelled:
            raise RunStopped()
        return self

    async def __aexit__(self, exc_type: object, exc: object, tb: object) -> None:
        if exc_type is None and self._rc.cancelled:
            raise RunStopped()


def run_state_stub(**overrides: Any) -> SimpleNamespace:
    """Run 状态服务替身：迁移默认返回一个非 None 记录（视为命中）。"""
    stub = SimpleNamespace(
        transition=lambda *_args, **_kwargs: object(),
        save_execution=lambda *_args, **_kwargs: None,
        update_completed_result=lambda *_args, **_kwargs: None,
    )
    stub.__dict__.update(overrides)
    return stub


# 用例级单例补丁；``conftest.reset_runtime_singletons`` 在每个用例结束后 ``undo``。
SINGLETONS = pytest.MonkeyPatch()


class _StubRegistry:
    """按名索引的工具定义替身，只覆盖节点用到的注册表读取接口。"""

    def __init__(self, definitions: dict[str, Any]) -> None:
        self._definitions = definitions

    def get_tool_definition(self, name: str) -> Any:
        return self._definitions.get(name)

    def get_all_tool_names(self) -> list[str]:
        return sorted(self._definitions)

    def placements(self) -> ToolPlacements:
        # 工具替身常只带节点要读的字段；没写位置的按过程算，与不在注册表里的工具一样。
        return ToolPlacements(
            {
                name: item.placement
                for name, item in self._definitions.items()
                if hasattr(item, "placement")
            }
        )


class _StubRegistryProxy:
    """注册表替身：每次读取都取 ``rc`` 的当前工具定义，用例创建替身后改字段仍生效。"""

    def __init__(self, rc: SimpleNamespace) -> None:
        self._rc = rc

    def __getattr__(self, name: str) -> Any:
        return getattr(_StubRegistry(self._rc.tool_definitions), name)


class _StubExecutorProxy:
    """执行器替身：转发到 ``rc`` 当前的 ``tool_executor``。"""

    def __init__(self, rc: SimpleNamespace) -> None:
        self._rc = rc

    def __getattr__(self, name: str) -> Any:
        return getattr(self._rc.tool_executor, name)


def singleton_getter(factory: Any) -> Any:
    """把替身工厂包成可替换 ``depends`` 单例 getter 的函数：保留 ``cache_clear`` 接口。

    ``depends`` 的 getter 都是 ``lru_cache`` 函数，进程级复位夹具会对它们调 ``cache_clear``；
    替身每次调用都现取，不缓存。
    """

    def getter() -> Any:
        return factory()

    getter.cache_clear = lambda: None  # type: ignore[attr-defined]
    return getter


def install_runtime_singletons(rc: SimpleNamespace) -> None:
    """把替身上的协作者装为节点直接取用的进程级单例（读取 ``rc`` 当前属性）。"""

    SINGLETONS.setattr(
        service_depends,
        "get_run_ledger",
        singleton_getter(lambda: rc.run_state),
    )
    SINGLETONS.setattr(
        service_depends, "get_session_message_queue", singleton_getter(lambda: rc.message_queue)
    )
    SINGLETONS.setattr(configuration, "_TOOL_REGISTRY", _StubRegistryProxy(rc))
    SINGLETONS.setattr(configuration, "_TOOL_EXECUTOR", _StubExecutorProxy(rc))


def admitting(names: Any = ()) -> Any:
    """``request_tools`` 替身：不带定义、只准入 ``names``（节点测试不发真实模型请求）。"""
    tools = RequestTools(schemas=(), admitted=frozenset(names))
    return lambda _context: tools


def runtime_stub(**overrides: Any) -> SimpleNamespace:
    rc = SimpleNamespace(
        run=SimpleNamespace(
            id=2,
            session_id=1,
            execution_data=ReactExecutionState(),
            terminal_permission_mode="request_approval",
        ),
        # 默认不是侧栏会话：不触发标题支线，需要它的用例显式覆盖 session。
        session=SimpleNamespace(
            id=1, session_type="delegated", title="测试对话", extra=SessionExtra()
        ),
        workspace=SimpleNamespace(id=1, root_path="."),
        agent=SimpleNamespace(
            structured_output=None,
            max_steps=10,
            model=SimpleNamespace(model_config_id="test/m1", context_window_k=128),
        ),
        request_tools=admitting(),
        banned_tools=frozenset(),
        preceding_run=None,
        tool_definitions={},
        tool_executor=None,
        run_state=run_state_stub(),
        # 替身里外部行都还在：确认与让位标记都按「行仍在队列中」成立。
        message_queue=SimpleNamespace(
            ack=lambda _session, ids: set(ids),
            mark_interrupted_work=lambda _session, ids: bool(ids),
        ),
        mailbox=RunMailbox(),
        session_space=SimpleNamespace(session_tool_schemas=(), session_deferred_schemas=()),
        event_sink=lambda _event: None,
        model=None,
        title_branch=None,
        resume_decision=None,
        cancelled=False,
    )
    rc.__dict__.update(overrides)
    rc.is_cancelled = lambda: rc.cancelled
    rc.stop_scope = lambda _waiting: _FlagStopScope(rc)
    rc.cancel_end_reason = lambda: "user_cancelled"
    install_runtime_singletons(rc)
    return rc


async def run_batch(rc: Any, calls: list[Any], *, approved: bool = False) -> list[Any]:
    """经 tools 节点执行一批 ``ToolCall``（step_id 为 ``step-1``），返回观察；替身 ``rc`` 装进执行作用域。
    ``approved`` 表示这一批是用户刚批准的那次调用。"""

    from app.core.workflow.execution_state.execution_scope import execution_scope
    from app.core.workflow.execution_state.tool_batch import ToolBatch
    from app.core.workflow.nodes.tools_node import _tools_node

    batch = ToolBatch(
        approved=approved,
        calls=[
            {
                "id": call.call_id,
                "type": "function",
                "function": {"name": call.tool_name, "arguments": call.arguments},
            }
            for call in calls
        ]
    )
    with execution_scope(rc, SimpleNamespace(visible_result_facts=tuple, current_turn=1)):
        patch = await _tools_node(ReactExecutionState(step_count=1, batch=batch))
    return patch["batch"].observations
