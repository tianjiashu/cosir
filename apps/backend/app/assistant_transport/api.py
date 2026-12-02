"""Assistant Transport API：Session 级命令、长订阅与历史分页。

命令只对 Session（或消息）寻址，不携带 run_id。本模块只做 HTTP 形状与错误映射，用例编排全部在
``AssistantTransportService``，wire schema 在 ``assistant_transport.request`` / ``state``。用户命令
等后端处理完这次命令再返回：输入问题 400、Session 不存在 404、状态冲突 409，成功 200 且响应体为
``{}``；只有取消是纯投递（202），是否停下以 snapshot 的 ``activity`` 为准。Run 输出与状态只经
snapshot 交给前端。attach 是跟随 Session 的长订阅，首帧即完整 snapshot（前端不另读），不触发业务执行。
"""

import asyncio
from collections.abc import Awaitable, Iterator
from contextlib import contextmanager

from fastapi import Depends, HTTPException, Query
from fastapi.responses import JSONResponse, StreamingResponse

from app.api.error_response import api_error
from app.app import app
from app.assistant_transport.request import (
    ApplyConfigurationRequest,
    DecisionRequest,
    FinishConfigurationRequest,
    ProposalHereRequest,
    SendMessageRequest,
    TerminalModeRequest,
)
from app.assistant_transport.service.assistant_transport_service import AssistantTransportService
from app.assistant_transport.state.snapshot_window import HistoryPage
from app.config.logging.logger import log
from app.models.errors.input_errors import UserInputRejectedError
from app.models.session.session_command_errors import SessionCommandConflictError
from app.service.attachment.image_normalizer import ImageNormalizationError
from app.service.depends import get_assistant_transport_service


@contextmanager
def _session_addressed() -> Iterator[None]:
    """「Session 不存在」的唯一映射：service 抛 ``KeyError``，这里收成 404。"""

    try:
        yield
    except KeyError as exc:
        raise HTTPException(status_code=404, detail="session not found") from exc


async def _accept(
    session_id: int,
    operation: str,
    call: Awaitable[object],
    status_code: int = 200,
) -> JSONResponse:
    """执行一次 Session 命令，并把输入错误、状态冲突映射为 Transport 错误。"""

    try:
        with _session_addressed():
            await call
    except SessionCommandConflictError as exc:
        raise api_error(409, exc.code, str(exc), retryable=exc.retryable) from exc
    except ImageNormalizationError as exc:
        raise api_error(
            503 if exc.code == "ATTACHMENT_STORAGE_UNAVAILABLE" else 400,
            exc.code,
            exc.message,
            retryable=exc.code in {"IMAGE_CONVERSION_FAILED", "ATTACHMENT_STORAGE_UNAVAILABLE"},
        ) from exc
    except UserInputRejectedError as exc:
        # 输入问题要用户自己改：400 + 具体原因，不要复用「状态冲突、刷新重试」那种误导文案。
        # ``str(exc)`` 是只进日志的诊断细节（胶囊路径、缺失资源），线上只回 ``message``。
        log.warning(
            "session_command_input_rejected",
            extra={
                "msg": "用户输入在投递前被拒",
                "data": {
                    "session_id": session_id,
                    "operation": operation,
                    "code": exc.code,
                    "detail": str(exc),
                },
            },
        )
        raise api_error(400, exc.code, exc.message, retryable=False) from exc
    except ValueError as exc:
        log.warning(
            "session_command_rejected",
            extra={
                "msg": "Session 命令领域校验失败，已使用安全错误文案",
                "data": {"session_id": session_id, "operation": operation, "error": str(exc)},
            },
        )
        raise api_error(
            409, "SESSION_STATE_CONFLICT", "当前会话状态不允许执行该操作，请刷新后重试", retryable=True
        ) from exc
    log.info(
        "session_command_accepted",
        extra={
            "msg": "Session 命令已处理",
            "data": {"session_id": session_id, "operation": operation},
        },
    )
    return JSONResponse(content={}, status_code=status_code)


@app.post("/sessions/{session_id}/messages")
async def send_message(
    session_id: int,
    request: SendMessageRequest,
    service: AssistantTransportService = Depends(get_assistant_transport_service),
) -> JSONResponse:
    """发送消息：默认立即处理（运行中插话，下一次模型请求前并入）；请求 ``queue`` 时，有活动 Run 就排队到
    它结束后每个 Run 一条依次处理（规则见 ``SessionActor.user_input_delivery``）。"""

    return await _accept(session_id, "send", service.send(session_id, request))


@app.post("/sessions/{session_id}/queued-messages/{message_id}/send-now")
async def send_queued_message_now(
    session_id: int,
    message_id: int,
    service: AssistantTransportService = Depends(get_assistant_transport_service),
) -> JSONResponse:
    """立即发送一条还没并入的用户消息：转为立即处理并停下当前执行中的工具调用（已并入时
    409 ``MESSAGE_CONSUMED``）。"""

    return await _accept(session_id, "send_now", service.send_now(session_id, message_id))


@app.delete("/sessions/{session_id}/queued-messages/{message_id}")
async def delete_queued_message(
    session_id: int,
    message_id: int,
    service: AssistantTransportService = Depends(get_assistant_transport_service),
) -> JSONResponse:
    """删除排队中的用户消息（已并入时 409 ``MESSAGE_CONSUMED``）。"""

    return await _accept(session_id, "delete_queued", service.delete_queued(session_id, message_id))


@app.post("/sessions/{session_id}/messages/{message_id}/withdraw")
async def withdraw_message(
    session_id: int,
    message_id: int,
    service: AssistantTransportService = Depends(get_assistant_transport_service),
) -> JSONResponse:
    """撤回最新一条已并入的用户消息开启的回合：只在 Session 静止时接受（否则 409
    ``RUN_NOT_STOPPED``），不开新 Run；前端把原内容放回输入框。"""

    return await _accept(session_id, "withdraw", service.withdraw(session_id, message_id))


@app.post("/sessions/{session_id}/resume")
async def resume_session(
    session_id: int,
    service: AssistantTransportService = Depends(get_assistant_transport_service),
) -> JSONResponse:
    """恢复 Session：最新 Run 为 cancelled / failed 时从 prepare_input 续跑；不可恢复时 409
    ``RUN_NOT_RESUMABLE``。"""

    return await _accept(session_id, "resume", service.resume(session_id))


@app.post("/sessions/{session_id}/terminal-approvals/{request_id}/decision")
async def terminal_decision(
    session_id: int,
    request_id: str,
    request: DecisionRequest,
    service: AssistantTransportService = Depends(get_assistant_transport_service),
) -> JSONResponse:
    """批准当前进程内的一条确定终端命令；旧请求返回 409。"""

    return await _accept(
        session_id,
        "terminal_approval",
        service.decide_terminal(session_id, request_id, request.decision),
    )


@app.post("/sessions/{session_id}/tool-calls/{tool_call_id}/do-here")
async def do_proposal_here(
    session_id: int,
    tool_call_id: str,
    request: ProposalHereRequest,
    service: AssistantTransportService = Depends(get_assistant_transport_service),
) -> JSONResponse:
    """「在这里做」一张 ``start_session`` 提议卡：在本会话发出「在这里做」的用户消息并记下结局；409
    ``PROPOSAL_UNAVAILABLE``（已开出、已有结局或所在回合已撤回）。"""

    return await _accept(
        session_id, "do_proposal_here", service.do_proposal_here(session_id, tool_call_id, request)
    )


@app.post("/sessions/{session_id}/tool-calls/{tool_call_id}/dismiss-proposal")
async def dismiss_proposal(
    session_id: int,
    tool_call_id: str,
    service: AssistantTransportService = Depends(get_assistant_transport_service),
) -> JSONResponse:
    """不要一张 ``start_session`` 提议卡（卡片上的 ✕）：之后不能再开，结局经快照推回；409
    ``PROPOSAL_UNAVAILABLE``（已开出、已选了在这里做或所在回合已撤回）。"""

    return await _accept(session_id, "dismiss_proposal", service.dismiss_proposal(session_id, tool_call_id))


@app.post("/sessions/{session_id}/configuration-proposals/{tool_call_id}/apply")
async def apply_configuration_proposal(
    session_id: int,
    tool_call_id: str,
    request: ApplyConfigurationRequest,
    service: AssistantTransportService = Depends(get_assistant_transport_service),
) -> JSONResponse:
    """应用一张配置提议卡：写入勾选（可能改过）的条目与密钥、验证，结局随快照推回；没有待登录的服务时同时发出
    「你应用了配置」的用户消息。400 ``CONFIGURATION_INVALID``（条目或密钥不成立），409 ``PROPOSAL_UNAVAILABLE``。"""

    return await _accept(
        session_id, "apply_configuration", service.apply_configuration(session_id, tool_call_id, request)
    )


@app.post("/sessions/{session_id}/configuration-proposals/{tool_call_id}/finish")
async def finish_configuration_proposal(
    session_id: int,
    tool_call_id: str,
    request: FinishConfigurationRequest,
    service: AssistantTransportService = Depends(get_assistant_transport_service),
) -> JSONResponse:
    """待登录的提议在用户登录授权（或跳过）之后收尾：按本机测试记录重算，发出应用消息；409 ``PROPOSAL_UNAVAILABLE``。"""

    return await _accept(
        session_id, "finish_configuration", service.finish_configuration(session_id, tool_call_id, request)
    )


@app.post("/sessions/{session_id}/configuration-proposals/{tool_call_id}/dismiss")
async def dismiss_configuration_proposal(
    session_id: int,
    tool_call_id: str,
    service: AssistantTransportService = Depends(get_assistant_transport_service),
) -> JSONResponse:
    """不要这张配置提议卡；409 ``PROPOSAL_UNAVAILABLE``（已有别的结局）。"""

    return await _accept(
        session_id, "dismiss_configuration", service.dismiss_configuration(session_id, tool_call_id)
    )


@app.post("/sessions/{session_id}/configuration-proposals/{tool_call_id}/restore")
async def restore_configuration_proposal(
    session_id: int,
    tool_call_id: str,
    service: AssistantTransportService = Depends(get_assistant_transport_service),
) -> JSONResponse:
    """把一张已应用的配置提议改过的配置还原；之后在别处又改过的项不动。409 ``PROPOSAL_UNAVAILABLE``。"""

    return await _accept(
        session_id, "restore_configuration", service.restore_configuration(session_id, tool_call_id)
    )


@app.post("/sessions/{session_id}/tool-calls/{tool_call_id}/decision")
async def submit_decision(
    session_id: int,
    tool_call_id: str,
    request: DecisionRequest,
    service: AssistantTransportService = Depends(get_assistant_transport_service),
) -> JSONResponse:
    """对一次等待用户决定的工具调用作出决定：同步校验后入队，由 Session 的 actor 唤醒或开新 Run。

    409 ``DECISION_NOT_AWAITED``（调用不在等待决定）/ ``DECISION_ALREADY_SUBMITTED``（已有未处理
    的决定）。"""

    return await _accept(session_id, "decide", service.decide(session_id, tool_call_id, request))


@app.post("/sessions/{session_id}/assistant/attach")
async def assistant_transport_attach(
    session_id: int,
    service: AssistantTransportService = Depends(get_assistant_transport_service),
) -> StreamingResponse:
    """订阅 Session 的 snapshot（长订阅），不触发业务 resume。"""

    with _session_addressed():
        records = await asyncio.to_thread(service.attach, session_id)
    return StreamingResponse(
        records,
        media_type="text/event-stream",
        headers={
            "Cache-Control": "no-cache",
            "Connection": "keep-alive",
            "X-Cosir-Session-Id": str(session_id),
        },
    )


@app.get("/sessions/{session_id}/assistant/messages")
def assistant_history_page(
    session_id: int,
    end: int = Query(ge=0),
    service: AssistantTransportService = Depends(get_assistant_transport_service),
) -> HistoryPage:
    """完整历史中位置 ``end`` 之前的一页，前端往上翻时取；``end`` 失效（快照已被替换）时 409。"""

    try:
        with _session_addressed():
            return service.get_history_page(session_id, end)
    except ValueError as exc:
        raise api_error(409, "HISTORY_STALE", "对话已更新，请重新加载更早的消息", retryable=False) from exc


@app.post("/sessions/{session_id}/cancel")
async def cancel_session(
    session_id: int,
    service: AssistantTransportService = Depends(get_assistant_transport_service),
) -> JSONResponse:
    """停止 Session 当前的执行或挂起的 Run，投递即 202；是否停下以 snapshot 的 ``activity`` 为准。

    按 session 而不是 run 取消：同一 Session 内 Run 串行，命中的永远是当前执行，不依赖前端可能滞后的
    run_id。运行中的 Run 在入口同步打取消信号，终态由 workflow 在检查点落定；挂起（``suspended``）
    的 Run 没有执行者，由 Session 调度 actor 直接迁移为 ``cancelled``；没有可停止的对象时什么也不做。
    重复请求幂等。HTTP 断连不会调用本端点。
    """

    return await _accept(session_id, "cancel", service.cancel(session_id), status_code=202)


@app.post("/sessions/{session_id}/tool-calls/{tool_call_id}/background")
async def background_tool_call(
    session_id: int,
    tool_call_id: str,
    service: AssistantTransportService = Depends(get_assistant_transport_service),
) -> JSONResponse:
    """把一次前台等待中的工具调用转到后台：工具立即以「已转后台」占位闭合，结论稍后回投。

    409 ``TOOL_CALL_NOT_DETACHABLE``：这次调用没有前台等待（已结束、本来就在后台或不支持）。
    结论与转后台同时到达时由登记表裁决，结论先到则本请求 409、工具照常返回结果。
    """

    return await _accept(
        session_id,
        "background_tool_call",
        asyncio.to_thread(service.background_tool_call, session_id, tool_call_id),
    )


@app.post("/sessions/{session_id}/tool-calls/{tool_call_id}/cancel")
async def cancel_tool_call(
    session_id: int,
    tool_call_id: str,
    service: AssistantTransportService = Depends(get_assistant_transport_service),
) -> JSONResponse:
    """取消一次工具调用，Run 与 Agent 继续执行。

    登记了后台结果的调用（前台等待或后台工作）撤销登记，不要求 Run 在执行；其余只给 Session 当前
    执行中的调用打工具级取消信号。成功只表示取消已被接受，工具调用终态以 snapshot 为准；
    409 ``TOOL_CALL_NOT_CANCELLABLE``：调用已结束、已标记过取消，或 Session 当前没有执行者。
    """

    return await _accept(
        session_id,
        "cancel_tool_call",
        asyncio.to_thread(service.cancel_tool_call, session_id, tool_call_id),
    )


@app.post("/sessions/{session_id}/terminal-permission")
async def set_terminal_permission(
    session_id: int,
    request: TerminalModeRequest,
    service: AssistantTransportService = Depends(get_assistant_transport_service),
) -> JSONResponse:
    """切换会话的终端权限：随时可切，Agent 的下一条命令生效；新值经 snapshot 投影。

    409 ``TERMINAL_SANDBOX_UNAVAILABLE``：本机确定不支持沙箱时不能选请求批准。
    """

    return await _accept(
        session_id,
        "terminal_permission",
        asyncio.to_thread(service.set_terminal_permission, session_id, request.mode),
    )
