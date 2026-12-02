"""一次驱动的进程内依赖作用域：这次驱动的运行上下文与消息上下文从哪取、执行事件往哪交。

数据事实保存在 Run 和 context，作用域不参与恢复。作用域存在 contextvars 里，``asyncio.to_thread`` 会把它带进
工作线程，所以节点的同步段与工具线程都能取到。
"""

from __future__ import annotations

from collections.abc import Iterator
from contextlib import contextmanager
from contextvars import ContextVar
from typing import TYPE_CHECKING

from app.core.events import WorkflowEventEnvelope

if TYPE_CHECKING:
    from app.core.context.runtime_message_context_manager import RuntimeMessageContextManager
    from app.core.workflow.execution_state.runtime_context import RuntimeContext

_runtime: ContextVar[RuntimeContext] = ContextVar("workflow_runtime")
_context: ContextVar[RuntimeMessageContextManager] = ContextVar("workflow_context")


@contextmanager
def execution_scope(runtime: RuntimeContext, context: RuntimeMessageContextManager) -> Iterator[None]:
    """同一驱动及其工具线程共享依赖；退出必定恢复上层作用域。"""
    rt = _runtime.set(runtime)
    ct = _context.set(context)
    try:
        yield
    finally:
        _context.reset(ct)
        _runtime.reset(rt)


def _runtime_context() -> RuntimeContext:
    return _runtime.get()


def _message_context() -> RuntimeMessageContextManager:
    return _context.get()


def emit(event: WorkflowEventEnvelope) -> None:
    """把执行事件交给装配方注入的 sink；同步投影（读写快照与库），线程安全由 snapshot 锁保证，所以不在事件
    循环线程上调用（``tests/event_loop_io_guard.py`` 守着）。

    消费失败不传回节点，由 sink 端口统一兜住（见 ``core.events.event_sink``）。
    """
    _runtime.get().event_sink(event)
