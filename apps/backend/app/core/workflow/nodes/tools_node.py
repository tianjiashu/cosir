"""执行当前模型批次的工具调用；结果写入归 observe 节点，挂起判定归 prepare_input。

调用按顺序逐个执行，不做执行层并发：一次回复带多个调用省下的是模型往返，与执行层是否并发无关；
能并发的调用大多是毫秒级的本地读取，或已在工具内部并发（``web_fetch`` 的多个 URL）。同批调用均分结果篇幅
（``ToolOutputBudget.per_call``），一批结果合起来不会一次塞满上下文。每个调用经
``asyncio.to_thread`` 在工作线程执行（复制 contextvars，继承 Run 的日志上下文）：同步阻塞的 handler
若占住事件循环，HTTP、SSE 与「停止」请求都会无响应。

每个调用自己投影生命周期：通过准入时由执行器发 ``running``，结束（含执行链异常、被门禁拒绝）时这里
立即发终态，所以排队中的调用不会先显示为运行中。

续跑与唤醒都从模型边界开始，不自动重放工具。工具执行的外部副作用不能随 context 编辑或取消回滚。
"""

import asyncio
from pathlib import Path
from typing import Any, cast

from app.common.config.configuration import get_tool_executor, get_tool_registry
from app.common.config.logging.logger import log
from app.core.tool.execute.tool_output_budget import ToolOutputBudget
from app.core.tool.execute.tool_terminal_projection import terminal_event
from app.core.tool.results.tool_cancelled import tool_cancelled
from app.core.tool.results.tool_error import tool_error
from app.core.tool.schemas import ToolCall, ToolExecutionContext, ToolObservation
from app.core.tool.schemas.request_tools import RequestTools
from app.core.workflow.execution_state.execution_scope import (
    _message_context,
    _runtime_context,
    emit,
)
from app.core.workflow.execution_state.react_execution_state import ReactExecutionState
from app.core.workflow.execution_state.react_route import ReactRoute
from app.core.workflow.execution_state.runtime_context import RuntimeContext
from app.models.enums.error_kind import ErrorKind
from app.models.message_context.message_metadata.tool_message_metadata import ToolResultFacts
from app.service import depends as service_depends


async def _yields_to_user_input(rc: RuntimeContext) -> bool:
    """本批还没开始的调用是否要为已投递的用户输入让位（插话的语义：同批没开始的调用让位）。

    mailbox 副本只说明「投递过」：本节点不持 Session 闸门，读到之后用户可能已撤回它，所以由
    ``mark_interrupted_work`` 按队列事实裁决并记下「已打断」，撤回方据此告诉模型。
    """
    ids = rc.mailbox.user_input_ids()
    if not ids:
        return False
    queue = service_depends.get_session_message_queue()
    return await asyncio.to_thread(queue.mark_interrupted_work, rc.session.id, ids)


async def _tools_node(state: ReactExecutionState) -> dict[str, Any]:
    """按顺序执行当前模型批次的调用，观察并入批次副本后流转到 observe 节点。

    参数串原样交给执行器，解码与校验归 ``ToolAccessGate``，畸形参数在那里形成错误观察；单个调用的执行链
    异常收口为它的 error 观察。canonical tool 消息由 observe 节点结算，是否挂起由 prepare_input 判定。

    需要用户决定的工具（``ToolDefinition.user_decision``）只能单独调用：与其他调用同批时整批不执行，由模型
    拆开重发——否则批准一个、同批其余已执行或仍在等待的状态无法收敛。

    协程被取消时已在线程里运行的工具不会被强杀（取消由工具自己轮询信号），之后的调用不再执行。事件循环
    在这里取：工作线程里取不到运行中的循环，而启动子 Run、投递实时输出都要回到它。
    """
    rc = _runtime_context()
    batch = state.batch
    step_id = f"step-{state.step_count}"  # 复用上一步 step_id（工具是 model 步的延续）
    calls = [
        ToolCall(
            tool_name=call["function"]["name"],
            arguments=call["function"]["arguments"],
            call_id=call["id"],
        )
        for call in batch.calls
    ]
    log.info(
        "tools_node_started",
        extra={
            "msg": f"准备执行 {len(calls)} 个工具调用，step_id={step_id}",
            "data": {"step_id": step_id, "call_ids": [call.call_id for call in calls]},
        },
    )
    hitl_names = sorted({call.tool_name for call in calls if _requires_user_decision(call)})
    if hitl_names and len(calls) > 1:
        observations = await asyncio.to_thread(
            _reject_mixed_decision_batch, rc, calls, step_id, hitl_names
        )
    else:
        loop = asyncio.get_running_loop()
        # 准入与发出这次请求时的工具集同源；整批共用一份，批内调用的结果不改变本批准入。
        context = _message_context()
        request_tools = rc.request_tools(context)
        visible = context.visible_tool_facts()
        batch_facts: list[ToolResultFacts] = []
        # 这一批调用的结果都落在当前回合的那条回复里（``_opens_turn``：工具结果属于发起调用的那一回合），
        # 执行前取一次快照：按回合聚合的展示投影据它分组，不能拿 Run 代替（一个 Run 可含多个回合）。
        turn = cast(int, context.current_turn)
        # 份额按整批调用数定（含之后可能让位的）：执行前就要定，各工具在自己的那一次截断里裁到它。
        output_budget_chars = ToolOutputBudget.per_call(len(calls))
        observations = []
        # 一旦让位，本批剩下的调用都不再执行；让位前每个调用开始前都要按事实重新判定一次。
        yielded = False
        for call in calls:
            yielded = yielded or await _yields_to_user_input(rc)
            if yielded:
                observation = tool_cancelled(
                    call.tool_name,
                    call.call_id,
                    reason="A new user message superseded this model's tool batch. "
                    "This call was not started; follow the new input before taking further actions.",
                )
                # 交出终态事件会投影（读写库），进线程。
                await asyncio.to_thread(_emit_terminal, rc, observation, step_id)
                observations.append(observation)
                continue
            observation = await asyncio.to_thread(
                _execute_call,
                rc,
                call,
                step_id,
                loop,
                request_tools,
                visible,
                tuple(batch_facts),
                output_budget_chars,
                turn,
            )
            observations.append(observation)
            if observation.facts is not None:
                batch_facts.append(observation.facts)
    log.info(
        "tools_node_completed",
        extra={
            "msg": f"工具批次处理完成，step_id={step_id}",
            # 只记结局与正文长度：完整结果在 context 表里，日志不脱敏，不该放进工具读到的文件或接口响应。
            "data": {
                "step_id": step_id,
                "results": [
                    {
                        "tool_call_id": o.tool_call_id,
                        "status": o.status,
                        "content_chars": len(o.content or ""),
                    }
                    for o in observations
                ],
            },
        },
    )
    return {
        "batch": batch.model_copy(update={"observations": observations}),
        "next_node": ReactRoute.OBSERVE,
    }


def _requires_user_decision(call: ToolCall) -> bool:
    definition = get_tool_registry().get_tool_definition(call.tool_name)
    return definition is not None and definition.user_decision


def _reject_mixed_decision_batch(
    rc: RuntimeContext, calls: list[ToolCall], step_id: str, hitl_names: list[str]
) -> list[ToolObservation]:
    log.warning(
        "tool_batch_rejected_mixed_user_decision",
        extra={
            "msg": "需要用户决定的工具未单独调用，整批拒绝执行",
            "data": {
                "session_id": rc.session.id,
                "run_id": rc.run.id,
                "step_id": step_id,
                "hitl_tools": hitl_names,
                "call_ids": [call.call_id for call in calls],
            },
        },
    )
    content = (
        f"{', '.join(hitl_names)} requires the user's decision and must be the only tool call in its "
        "response; none of the tool calls in this response were executed. Call it alone, and issue "
        "the other tool calls in a separate response."
    )
    observations = [tool_error(call.tool_name, content, call.call_id) for call in calls]
    for observation in observations:
        _emit_terminal(rc, observation, step_id)
    return observations


def _execute_call(
    rc: RuntimeContext,
    call: ToolCall,
    step_id: str,
    loop: asyncio.AbstractEventLoop,
    request_tools: RequestTools,
    visible_facts: tuple[ToolResultFacts, ...],
    batch_facts: tuple[ToolResultFacts, ...],
    output_budget_chars: int,
    turn: int,
) -> ToolObservation:
    """执行单个调用并发终态；未知工具名也交给执行器，由准入门禁产出稳定观察。

    每个调用各建一份不可变执行上下文：Run / step 事实取自 ``rc``，调用身份只取自 ``call``。
    """
    execution_context = ToolExecutionContext(
        session_id=rc.session.id,
        workspace_id=rc.workspace.id,
        workspace_root=Path(rc.workspace.root_path),
        step_id=step_id,
        run_id=rc.run.id,
        turn=turn,
        agent=rc.agent,
        event_loop=loop,
        event_sink=rc.event_sink,
        tool_call_id=call.call_id,
        request_tools=request_tools,
        visible_facts=visible_facts,
        batch_facts=batch_facts,
        output_budget_chars=output_budget_chars,
        # 启动命令时现读：用户随时切换终端权限，降权立即对下一条命令生效。
        read_terminal_mode=lambda: service_depends.get_session_service().effective_terminal_mode(
            rc.session.id
        ),
    )
    try:
        observation = get_tool_executor().execute(
            call, execution_context=execution_context, request_tools=request_tools
        )
    except Exception as exc:  # noqa: BLE001 —— 边界：_internal_error 记录并收口为 error 观察
        observation = _internal_error(execution_context, call, exc)
    _emit_terminal(rc, observation, step_id)
    return observation


def _emit_terminal(rc: RuntimeContext, observation: ToolObservation, step_id: str) -> None:
    emit(
        terminal_event(
            observation,
            session_id=rc.session.id,
            run_id=rc.run.id,
            step_id=step_id,
            tool_call_id=observation.tool_call_id,
        )
    )


def _internal_error(
    execution_context: ToolExecutionContext, call: ToolCall, exc: Exception
) -> ToolObservation:
    """执行链自身异常（handler 异常已由 runner 归一化）：副作用未知，引导模型先核实状态而不是重试。"""
    log.error(
        "tool_call_internal_error",
        extra={
            "msg": "工具调用执行链内部异常，已收口为 error 观察",
            "data": {
                "error_kind": ErrorKind.RUNTIME_FAILED.value,
                "tool_name": call.tool_name,
                "tool_call_id": call.call_id,
                "session_id": execution_context.session_id,
                "step_id": execution_context.step_id,
                "error": str(exc),
            },
        },
        exc_info=True,
    )
    return tool_error(
        call.tool_name,
        f"Internal error in the agent runtime while running this tool ({type(exc).__name__}); not caused by "
        "your arguments. It may or may not have run: check the state before acting again, and tell the "
        "user if it repeats.",
        call.call_id,
    )
