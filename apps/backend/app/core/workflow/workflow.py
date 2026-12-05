"""业务 ReAct 循环：按 ``ReactRoute`` 流转的节点注册表；单一执行者、单一入口；持久进度归 Run。"""

from __future__ import annotations

import asyncio
import inspect
from collections.abc import Awaitable, Callable
from pathlib import Path
from typing import Any

from app.core.context.runtime_message_context_manager import RuntimeMessageContextManager
from app.core.llm_provider.model_factory import build_chat_model
from app.core.workflow.branch import session_title
from app.core.workflow.execution_state.execution_scope import execution_scope
from app.core.workflow.execution_state.react_execution_state import ReactExecutionState
from app.core.workflow.execution_state.react_route import ReactRoute
from app.core.workflow.execution_state.run_usage_stats import RunUsageStats
from app.core.workflow.execution_state.runtime_context import RuntimeContext
from app.core.workflow.nodes.model_node import _model_node
from app.core.workflow.nodes.node_outcome import RunStopped
from app.core.workflow.nodes.observation_node import _observe_node
from app.core.workflow.nodes.prepare_input_node import _prepare_input_node
from app.core.workflow.nodes.structured_output_node import _structured_output_node
from app.core.workflow.nodes.tools_node import _tools_node
from app.core.workflow.notices.drive_notices import drive_notices
from app.service import depends as service_depends
from app.common.workspace_instruction import find_workspace_instruction_file

_Node = Callable[[ReactExecutionState], Awaitable[dict[str, Any]] | dict[str, Any]]


class ReactLikeWorkflow:
    """按 ``ReactRoute`` 流转的节点循环；不提供图重放或任意节点恢复。

    扩展方式：``ReactRoute`` 新增成员，在 ``__init__`` 的节点表里登记对应节点，由上游节点返回
    该 route 流入。
    入口只有 ``prepare_input``：新 Run、续跑、唤醒、交接都从它进入；它也是每次请求模型前
    的唯一关口，依次判定取消、挂起、步数上限，再并入 mailbox 中的消息后流向 ``model``。挂起时工具调用
    已在本步闭合，Run 进度不冻结任何调用。新增节点必须能在重新进入后安全重跑，或在下一次模型请求前完成；
    没有要等的东西就写成同步函数（由 :meth:`_run_node` 放进线程），有要等的写成协程、同步段自己进线程。
    """

    def __init__(self) -> None:
        self._nodes = {
            ReactRoute.PREPARE_INPUT: _prepare_input_node,
            ReactRoute.MODEL: _model_node,
            ReactRoute.TOOLS: _tools_node,
            ReactRoute.OBSERVE: _observe_node,
            ReactRoute.STRUCTURED_OUTPUT: _structured_output_node,
        }

    async def run(self, rc: RuntimeContext) -> None:
        """驱动一次 Run：解析本次独占的模型、按持久化进度补齐驱动期状态，再循环节点直到 END。

        ``rc`` 由装配方注入本次 Run 的事实与协作者；工具定义不绑在模型上，每次请求由节点经
        ``rc.request_tools(context)`` 现取。client 归本次驱动独占，标题支线也复用它，所以关闭前先收尾支线（见
        ``branch.session_title.settle``）。
        """
        model = build_chat_model(rc.agent.model)
        rc.model = model
        try:
            await self._drive(rc)
        except RunStopped:
            return
        finally:
            # 标题支线复用这个 client：先收尾支线再关闭。
            try:
                await session_title.settle(rc)
            finally:
                await model.close()

    async def _drive(self, rc: RuntimeContext) -> None:
        """从 ``prepare_input`` 进入，循环节点直到 END；调用方不传恢复模式。

        节点按自己的形态调度：协程节点在事件循环上跑，只把真要等的（模型流、工具线程）留在循环上，同步段
        自己进线程；同步节点整个放进线程（:meth:`_run_node`）。准备段同理（:meth:`_prepare`）。
        """
        context, state = await asyncio.to_thread(self._prepare, rc)
        with execution_scope(rc, context):
            # 终态由产出节点就地落定，循环到 END 只停止驱动。
            while state.next_node != ReactRoute.END:
                patch = await self._run_node(self._nodes[state.next_node], state)
                state = state.model_copy(update=patch)
                await asyncio.to_thread(
                    service_depends.get_run_ledger().save_execution, rc.run.id, state
                )

    @staticmethod
    def _prepare(rc: RuntimeContext) -> tuple[RuntimeMessageContextManager, ReactExecutionState]:
        """驱动的准备段：从库重建上下文、找工作区指令文件、推导驱动通知、取新驱动的执行状态。

        整段是同步 IO（读库、扫目录、读配置），由 :meth:`_drive` 放进线程；mailbox 是线程安全的。
        """
        context = rc.session_space.get_context_manager(agent=rc.agent)
        context.begin_run(rc.run)
        rc.workspace_instruction = find_workspace_instruction_file(Path(rc.workspace.root_path))
        # 推导要读重建后的上下文；mailbox 已在驱动开始时重置，投进的通知随本次驱动写入或丢弃。
        for notice in drive_notices(rc, context):
            rc.mailbox.notify(notice)
        if rc.run.usage is not None:
            rc.usage_stats = RunUsageStats(**rc.run.usage)
        # 整个执行状态都落库，但新驱动只延续跨驱动事实，总从 prepare_input 进入（见 for_new_drive）。
        return context, rc.run.execution_data.for_new_drive(rc.agent.max_steps)

    @staticmethod
    async def _run_node(node: _Node, state: ReactExecutionState) -> dict[str, Any]:
        """协程节点直接 await；同步节点放进线程（``to_thread`` 带着执行作用域的 contextvars 过去）。"""
        if inspect.iscoroutinefunction(node):
            return await node(state)
        return await asyncio.to_thread(node, state)
