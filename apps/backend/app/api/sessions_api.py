"""会话领域端点。

包含会话查询、事件与运行期缓存 取消端点。所有端点通过模块级 ``@app.*`` 装饰器
直接注册到 ``app.api.app.app`` 单例中。

分层约定：会话查询、轮次列表与事件回放均依赖业务 service；删除（停止加删除记录）经
``SessionService.delete_session_tree``。
"""

import asyncio

from fastapi import Depends, HTTPException, Query

from app.api.schemas import (
    DeleteSessionResponse,
    ForkSessionRequest,
    SessionObservationResponse,
    SessionResponse,
)
from app.app import app
from app.models.errors.deletion_errors import DeletionBusyError, SessionNotDeletableError
from app.models.session.session_command_errors import SessionCommandConflictError
from app.models.session.session_fork_errors import SessionForkConflictError
from app.service.conversation.session_context_service import (
    SessionContextService,
)
from app.service.depends import (
    get_session_context_service,
    get_session_proposal_service,
    get_session_service,
)
from app.service.session.session_proposal_service import SessionProposalService
from app.service.session.session_service import SessionService


@app.get("/sessions/{session_id}/observation", response_model=SessionObservationResponse)
async def observe_session(
    session_id: int,
    turn: int | None = Query(default=None, gt=0),
    context_service: SessionContextService = Depends(
        get_session_context_service
    ),
) -> SessionObservationResponse:
    """会话观测：Session 的全部消息行与运行节点，或只看一个回合。"""

    try:
        observation = context_service.observe_session(session_id, turn=turn)
    except KeyError as exc:
        raise HTTPException(status_code=404, detail="session not found") from exc
    return SessionObservationResponse.from_observation(observation)


@app.get("/sessions/{session_id}")
async def get_session(
    session_id: int,
    session_service: SessionService = Depends(get_session_service),
) -> SessionResponse:
    """返回单个会话及其派生状态。

    参数:
        session_id: 来自路由的会话标识。
        session_service: 通过依赖注入的会话 service。

    返回:
        指定会话的 ``SessionResponse``。

    异常:
        HTTPException: 当会话不存在时抛出。

    副作用:
        无（仅读取）。
    """

    try:
        session = session_service.get_session(session_id)
    except KeyError as exc:
        raise HTTPException(status_code=404, detail="session not found") from exc
    return SessionResponse.from_record(session)


@app.post("/sessions/{session_id}/fork")
async def fork_session(
    session_id: int,
    payload: ForkSessionRequest,
    session_service: SessionService = Depends(get_session_service),
) -> SessionResponse:
    """从源 Session 的某条回复往后分叉：新 Session 继承到这条回复为止的上下文。"""

    try:
        target = await session_service.fork_session(session_id, turn=payload.turn)
    except KeyError as exc:
        raise HTTPException(status_code=404, detail="session or message not found") from exc
    except SessionForkConflictError as exc:
        raise _conflict(exc.code, exc.message, retryable=exc.retryable) from exc
    return SessionResponse.from_record(target)


@app.post("/sessions/{session_id}/tool-calls/{tool_call_id}/start-session")
async def start_proposed_session(
    session_id: int,
    tool_call_id: str,
    proposals: SessionProposalService = Depends(get_session_proposal_service),
) -> SessionResponse:
    """用户点了 ``start_session`` 的提议卡：开出会话；同一次提议重复点击返回同一个。

    和分叉同属「建出新会话并返回它」，所以在这里；提议卡上只改本会话状态的命令（不要、在这里做）在
    ``assistant_transport/api.py``。409：``PROPOSAL_UNAVAILABLE``（提议已有去向），或复制冲突（同分叉）。
    """

    try:
        target = await asyncio.to_thread(proposals.start_proposed, session_id, tool_call_id)
    except KeyError as exc:
        raise HTTPException(status_code=404, detail="session not found") from exc
    except SessionCommandConflictError as exc:
        raise _conflict(exc.code, str(exc), retryable=exc.retryable) from exc
    except SessionForkConflictError as exc:
        raise _conflict(exc.code, exc.message, retryable=exc.retryable) from exc
    return SessionResponse.from_record(target)


@app.post("/sessions/{session_id}/read")
async def mark_session_read(
    session_id: int,
    session_service: SessionService = Depends(get_session_service),
) -> dict[str, object]:
    """用户看过了这个会话的结果：清掉侧栏的未读标记（规则见 ``SessionService.mark_result_read``）。"""

    try:
        session_service.mark_result_read(session_id)
    except KeyError as exc:
        raise HTTPException(status_code=404, detail="session not found") from exc
    return {}


@app.delete("/sessions/{session_id}")
async def delete_session(
    session_id: int,
    session_service: SessionService = Depends(get_session_service),
    with_children: bool = Query(default=False, alias="withChildren"),
) -> DeleteSessionResponse:
    """删除单个会话及其级联的轮次与运行时事件。

    参数:
        session_id: 来自路由的会话标识。
        session_service: 通过依赖注入的会话 service（负责级联清理）。
        with_children: 为真时连同侧栏树上挂在它下面的全部会话（分叉、提议开出的）一起删除；默认只删这一个，
            它们改挂到上一级。

    返回:
        删除结果 ``DeleteSessionResponse``。

    异常:
        HTTPException: 会话不存在时 404；删除闸门忙时 409（可重试）；目标是委派子 Agent 时 409
            ``SESSION_NOT_DELETABLE``（随派生方删除）。

    副作用:
        经 ``SessionService.delete_session_tree``：先停止派生子树的活动执行并等待释放，再级联
        删除；挂在它下面的会话默认不删除、改挂到上一级，``withChildren`` 时一并删除。
    """

    try:
        deleted_session_ids = await session_service.delete_session_tree(session_id, with_children=with_children)
    except KeyError as exc:
        raise HTTPException(status_code=404, detail="session not found") from exc
    except DeletionBusyError as exc:
        raise _conflict(exc.code, exc.message, retryable=True) from exc
    except SessionNotDeletableError as exc:
        raise _conflict(exc.code, exc.message, retryable=False) from exc
    return DeleteSessionResponse(
        session_id=session_id, deleted=True, deleted_session_ids=sorted(deleted_session_ids)
    )


def _conflict(code: str, message: str, *, retryable: bool) -> HTTPException:
    """本模块的 409 形状：``detail`` 即 ``{code, message, retryable}``（Transport 命令的形状见其 ``_accept``）。"""
    return HTTPException(status_code=409, detail={"code": code, "message": message, "retryable": retryable})
