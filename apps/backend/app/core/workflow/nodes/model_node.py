"""模型步骤：消费模型的流帧（正文、思考、工具调用、用量），按结束原因选择下一步。"""

import asyncio
from contextlib import aclosing
from typing import cast

from openai.types.chat import (
    ChatCompletionMessageFunctionToolCallParam,
    ChatCompletionMessageParam,
)

from app.common.config.configuration import get_tool_registry
from app.common.config.logging.logger import log
from app.common.message_content import content_to_text
from app.core.context.context_entry import ContextEntry
from app.core.events import ModelResponseCommittedEvent
from app.core.llm_provider.base.invalid_model_response import InvalidModelResponse
from app.core.llm_provider.base.model_response import ModelResponse
from app.core.llm_provider.base.model_stream_frame import ModelStreamFrame
from app.core.tool.schemas.request_tools import RequestTools
from app.core.workflow.execution_state.execution_scope import (
    _message_context,
    _runtime_context,
    emit,
)
from app.core.workflow.execution_state.react_execution_state import ReactExecutionState
from app.core.workflow.execution_state.react_route import ReactRoute
from app.core.workflow.execution_state.tool_batch import ToolBatch
from app.core.workflow.message_queue.session_message import NoticeBody
from app.core.workflow.nodes.model_stream_state_machine import (
    ModelStreamStateMachine,
)
from app.core.workflow.nodes.node_outcome import RunStopped, route_state
from app.core.workflow.notices.finish_reminder import finish_reminder
from app.core.workflow.run_failure import WorkflowRunFailure
from app.models.enums.error_kind import ErrorKind
from app.models.run.run_status import RunTransition
from app.service import depends as service_depends

# 拿到了完整响应但不能用的两种结束原因 → Run 的失败 code。
_UNUSABLE_STOPS: dict[str, ErrorKind] = {
    "refusal": ErrorKind.MODEL_CONTENT_BLOCKED,
    "context_full": ErrorKind.MODEL_CONTEXT_WINDOW_EXCEEDED,
}


def _calls(entry: ContextEntry) -> list[ChatCompletionMessageFunctionToolCallParam]:
    """响应行里的工具调用（id 已冻结成 Session 内唯一）。"""
    return cast(
        list[ChatCompletionMessageFunctionToolCallParam], entry.message.get("tool_calls") or []
    )


async def _model_node(state: ReactExecutionState) -> dict[str, object]:
    """模型边界：取消落定与模型请求的唯一入口；本步输入已由 prepare_input 节点组装。

    取消分两段：进入本步之前由 prepare_input 检查并落定（遇取消不取 mailbox，取消不会吞掉排队
    消息）；之后每次等下一帧都在 ``rc.stop_scope`` 里，信号当场打断请求（含开请求前：加载上下文期间到达的
    取消不会白发一次请求）。本节点检出的取消统一在 ``except RunStopped`` 里落定。
    流结束到响应提交（``include_in_context=True``）之间预览过的调用不在上下文里，RunDriver 的失败
    收尾看不到，这段内的失败由本节点收敛为 cancelled；提交之后的失败归 RunDriver 按上下文补结果。
    调用 Run 独占的模型，逐帧替换持久化响应，结束后纳入上下文；部分输出留作展示，
    不进入模型上下文或工具执行。工具调用只丢弃缺 id 或名字的残片，工具名与参数都交 tools 节点由准入
    门禁裁决（不认识的名字得到一条错误观察，模型据此改正，而不是静默丢掉后误判为最终回复）；无调用时，
    有结束原因时落定 Run（后台工作属于 Session，不等它们：结论稍后到达时唤醒或开出新 Run；委派子会话名下
    还有派生会话没了结时先提醒一次，见 ``finish_reminder``）；缺少结束原因时，
    输出仅供展示并重新请求模型。模型拒绝作答或上下文装不下时，这条响应不进上下文，Run 以对应的
    模型错误失败（见 ``_UNUSABLE_STOPS``）。"""

    rc = _runtime_context()
    model = rc.model

    step_count = state.step_count + 1
    session_id = rc.session.id
    run_id = rc.run.id
    step_id = f"step-{step_count}"

    # 用户输入与运行期通知已由 prepare_input 节点写入；load_message() 出口已归一化 assistant
    # 消息。load_message 含附件读取，工具集要读上下文与延迟工具目录：都离开事件循环。
    messages, tools = await asyncio.to_thread(_request_inputs)

    log.info(
        "model_node_started",
        extra={
            "msg": f"模型节点开始执行，step_id={step_id}",
            "data": {
                "step_id": step_id,
                "step_count": step_count,
                "message_count": len(messages),
            },
        },
    )
    # 请求阶段与输出事件由同一状态机管理；工具批次仅承担后续执行交接。状态机的每次调用都会交出事件
    # （投影要读写库），所以和落库一样只在线程里调用；同一步里的调用依次 await，顺序不变。
    batch = ToolBatch()
    parts = ModelStreamStateMachine(session_id=session_id, run_id=run_id, step_id=step_id)

    # 聚合归模型实现；这里只留最后一帧的累计响应，与它落库后的那一行（调用 id 以行里的为准）。
    response: ModelResponse | None = None
    entry: ContextEntry | None = None

    # 模型阶段跟这一步的生命周期：所有出口（落定、交给 tools、续写、取消、失败）都在最外层清除。
    try:
        # 两层边界：内层是流的生命周期（取消在流收口内落定，正文与意图在任何出口都先 finish）；
        # 外层是「响应提交前」——调用只在流里预览过、还没随响应进上下文，RunDriver 的失败收尾看不到，
        # 这段内的任何失败都由这里写成事实。提交之后的失败由 RunDriver 按上下文补结果。
        try:
            try:
                await asyncio.to_thread(parts.start)
                async with aclosing(model.stream(messages, tools=tools)) as frames:
                    while True:
                        # 只有等下一帧（含建连、等响应头、SDK 重试）在作用域里：停止当场打断并关流。进入时
                        # 已有信号就不开请求；最后一帧之后到达的信号在退出时检出，不进完成判定。
                        async with rc.stop_scope("model_stream"):
                            try:
                                frame = await anext(frames)
                            except StopAsyncIteration:
                                break
                        response = frame.response
                        # 逐帧落库是阻塞写（别的线程持写锁时 SQLite 会原地等），投影要读快照：都放进线程。
                        # 留在作用域外：打断撤销不了线程，会与取消落定并发写。
                        entry = await asyncio.to_thread(_record_frame, parts, frame)
                if response is None or entry is None:
                    raise InvalidModelResponse("stream produced no frame")
            except RunStopped:
                log.info(
                    "model_node_cancelled_usage_summary",
                    extra={
                        "msg": "模型调用已关闭，保存中断输出并收口工具预览",
                        "data": {
                            "session_id": session_id,
                            "run_id": run_id,
                            "step_id": step_id,
                            "usage": _usage_log(response),
                        },
                    },
                )
                await asyncio.to_thread(_settle_cancel, parts, run_id)
                raise
            finally:
                await asyncio.to_thread(parts.finish)
            continuation = await asyncio.to_thread(
                _commit_response, parts, response, entry, step_id, step_count
            )
            if continuation is not None:
                return continuation
        except RunStopped:
            raise
        except Exception:
            await asyncio.to_thread(parts.cancel)
            raise

        return await asyncio.to_thread(_route_committed, state, batch, entry, response, step_count)
    finally:
        await asyncio.to_thread(parts.exit)


def _request_inputs() -> tuple[list[ChatCompletionMessageParam], RequestTools]:
    """这次请求的消息与工具集；同步 IO，由节点放进线程。"""
    context = _message_context()
    return context.load_message(), _runtime_context().request_tools(context)


def _context_window() -> int:
    """本次驱动所用模型的窗口上限（tokens）。"""
    return _runtime_context().agent.model.context_window_k * 1000


def _save_response(response: ModelResponse, *, include_in_context: bool) -> ContextEntry:
    """把累计响应写进本次调用的那一行，连同请求所用模型的窗口（占用按这一行算）。"""
    return _message_context().save_model_response(
        response, context_window=_context_window(), include_in_context=include_in_context
    )


def _usage_log(response: ModelResponse | None) -> dict[str, int | None] | None:
    return None if response is None or response.usage is None else response.usage.model_dump()


def _record_frame(parts: ModelStreamStateMachine, frame: ModelStreamFrame) -> ContextEntry:
    """一帧：替换持久化响应，再交给状态机投影；返回落库后的那一行。"""
    entry = _save_response(frame.response, include_in_context=False)
    # 工具预览用落库后的调用身份（id 已冻结）；参数只在流结束后解析一次。
    parts.receive(
        source_sequence=entry.sequence,
        turn=entry.turn,
        text=frame.text_delta,
        reasoning=frame.reasoning,
        tool_delta=frame.tool_delta,
        tool_calls=_calls(entry),
    )
    return entry


def _settle_cancel(parts: ModelStreamStateMachine, run_id: int) -> None:
    """取消落定：收敛预览过的调用，再把 Run 迁移为 cancelled。"""
    rc = _runtime_context()
    # 取消时工具 part 的收敛由状态机按「本请求已投影的调用」完成，不再查询生命周期记录。
    parts.cancel()
    service_depends.get_run_ledger().transition(
        run_id,
        RunTransition.CANCEL,
        end_reason=rc.cancel_end_reason(),
    )


def _commit_response(
    parts: ModelStreamStateMachine,
    response: ModelResponse,
    entry: ContextEntry,
    step_id: str,
    step_count: int,
) -> dict[str, object] | None:
    """流结束后的提交：不可用的响应让 Run 失败，缺结束原因时丢弃并续写（返回续写的路由），否则纳入上下文、
    返回 ``None``。仍在「响应提交前」边界之内：这里的失败由节点外层收敛预览过的调用。"""
    rc = _runtime_context()
    run_id = rc.run.id

    failure = _UNUSABLE_STOPS.get(response.stop or "")
    if failure is not None:
        # 这条响应不进上下文（留库供展示）：拒绝的内容不该回传给模型，装不下的上下文再请求也是
        # 同样的结果。预览过的调用由外层失败边界收敛。
        _message_context().abandon_model_response()
        log.warning(
            "model_node_response_unusable",
            extra={
                "msg": f"模型没有给出可用的响应，step_id={step_id}",
                "data": {
                    "step_id": step_id,
                    "run_id": run_id,
                    "stop": response.stop,
                    "stop_reason": response.stop_reason,
                    "stop_detail": response.stop_detail,
                },
            },
        )
        raise WorkflowRunFailure(
            failure.value,
            f"model stopped with {response.stop_reason}",
            vendor_message=response.stop_detail,
        )

    if not _calls(entry) and response.stop is None:
        parts.cancel()
        _message_context().abandon_model_response()
        rc.mailbox.notify(
            NoticeBody(
                content="Please continue the unfinished task.",
                notice_kind="model_continuation",
            )
        )
        return route_state(step_count, ReactRoute.PREPARE_INPUT)

    log.info(
        "model_node_completed",
        extra={
            "msg": f"模型产出完成，step_id={step_id}",
            "data": {
                "step_id": step_id,
                "output_text_length": len(content_to_text(entry.message.get("content"))),
                "stop": response.stop,
                "stop_reason": response.stop_reason,
                "usage": _usage_log(response),
            },
        },
    )
    _save_response(response, include_in_context=True)
    emit(
        ModelResponseCommittedEvent(
            session_id=rc.session.id,
            run_id=run_id,
            step_id=step_id,
            usage=response.usage,
            context_window=_context_window(),
        )
    )
    return None


def _route_committed(
    state: ReactExecutionState,
    batch: ToolBatch,
    entry: ContextEntry,
    response: ModelResponse,
    step_count: int,
) -> dict[str, object]:
    """响应已纳入上下文之后：有调用交给 tools，否则（必要时先提醒一次）落定 Run。"""
    rc = _runtime_context()
    run_id = rc.run.id
    step_id = f"step-{step_count}"
    calls = _calls(entry)
    if calls:
        # 有任意调用都进 tools 节点；工具名与参数是否合法由执行边界决定，失败由 observe 结算；
        # 工具结果是否回流 model 也由 observe 决定。
        batch.calls = calls
        return {**route_state(step_count, ReactRoute.TOOLS), "batch": batch}

    # 委派子会话停下时名下还有派生会话没了结：先提醒一次，再走一步（见 ``finish_reminder``）。这条回复已纳入
    # 上下文、照常展示，最终回复改取之后那条；步数到顶时不提醒，免得把完成拖成「步数用完」的失败。
    if step_count < state.step_limit:
        reminder = finish_reminder(rc, _message_context())
        if reminder is not None:
            rc.mailbox.notify(reminder)
            log.info(
                "model_node_finish_reminded",
                extra={
                    "msg": "停下时名下还有派生会话没了结，提醒后再走一步",
                    "data": {
                        "step_id": step_id,
                        "run_id": run_id,
                        "open_items": reminder.open_items,
                    },
                },
            )
            return route_state(step_count, ReactRoute.PREPARE_INPUT)

    # 无工具调用且拿到了结束原因：正文可以为空；结构化处理作为已完成 Run 的支线。
    #
    # 「这次响应是最终回复」只能在这里、整段流收完之后判定，没法在正文出来之前知道。实测
    # （2026-11-14，deepseek-flash 与 deepseek-v4-pro 各 12 次流式请求，纯文字 / 给了工具但只答文字 /
    # 只调工具 / 先说话再调工具四种情形）分块顺序无一例外是：
    #
    #     空的首块（只声明角色）→ 推理 → 正文 → 工具调用 → 结束信号
    #
    # finish_reason 每次都只出现一次、在最后一块，那一块不带正文或工具增量（与用量同块）。「先说话再
    # 调工具」时正文块排在工具调用块前面，所以看到正文时无从知道后面是结束还是工具调用。只测了
    # DeepSeek；这是 OpenAI 流式协议的通行顺序，其他兼容厂商未实测。
    #
    # 由此定下的取舍：模型的最终正文拦不住——它已经流给用户了。所以 Run 带着未答的提问完成时
    # （提问挂着时被后台结果唤醒、模型说完话就结束），不为「回到挂起」另做一套判定：正文照常显示，
    # 提问的去留由落定点按结局决定（见 ``SessionActor._expire_decisions``）。
    # 最终回复可能不止这一条：同一回合里紧挨着的、只调用了回复本身那类工具的回复也算（规则见
    # ``core/context/final_reply``）；``final_output`` 与事件里的序号都取这一组。
    reply_sequences, final_answer = _message_context().final_reply(
        get_tool_registry().reply_tool_names()
    )
    structured = rc.agent.structured_output is not None
    log.info(
        "model_node_final_response",
        extra={
            "msg": f"模型给出最终回复，即将落库，step_id={step_id}",
            "data": {
                "step_id": step_id,
                "output_text_length": len(final_answer),
                "stop": response.stop,
                "structured_output_pending": structured,
            },
        },
    )
    completed = service_depends.get_run_ledger().transition(
        run_id,
        RunTransition.COMPLETE,
        final_output=final_answer,
        response_sequences=reply_sequences,
        end_reason=response.stop,
    )
    return route_state(
        step_count,
        ReactRoute.STRUCTURED_OUTPUT if structured and completed else ReactRoute.END,
    )
