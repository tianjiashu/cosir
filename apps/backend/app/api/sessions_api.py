"""会话领域端点，以及应用级的 Session 推送（NDJSON 长连接）。

端点包含会话查询、分叉、提议开出、已读与删除，全部通过模块级 ``@app.*`` 装饰器直接注册到
``app.api.app.app`` 单例中。分层约定：会话查询、轮次列表与事件回放均依赖业务 service；删除（停止加
删除记录）经 ``SessionService.delete_session_tree``。

推送是一条连接覆盖全部 Session 与工作区：侧栏同时显示多个工作区，按工作区分开会让连接数随之增长
（本机 HTTP/1.1 每个主机只有 6 条连接）。每个 Session 的状态值是
``{executionStatus, awaitingDecisions, awaitingApprovals, unread}``（执行状态、等你回答与等你批准的调用数、
结果是否已读，见 ``app.models.session.session_status``）。帧：

- ``full``：状态整表 ``{session_id: 值}``，覆盖全部现存 Session（含委派子会话与没有 Run 的未开始会话），
  连接建立时与每隔 ``_RECONCILE_SECONDS`` 各发一次，覆盖订阅与整表读取交错或投递失败漏掉的变化；
  前端也按它对账存在性（不在表里即已删除，id 自增不复用），兜住断开期间漏掉的 ``removed``；
- ``removed``：``sessionIds`` 是删除提交后实际删掉的 Session（多批合并去重、升序），同一批里先于
  ``changed`` 发出，``changed`` 不再含这些 id；
- ``changed``：本批状态变化的 Session（同一 Session 只留最新值）；
- ``catalog``：目录失效（见 ``SessionFeed``）：``workspaces`` 为 true 表示工作区列表变了，
  ``workspaceIds`` 是侧栏 Session 有变化的工作区；前端据此重读目录接口。断开期间漏掉的失效由前端
  重连后整体重读目录收敛，所以不进周期对账；
- ``heartbeat``：安静时定期发，前端据此判断连接仍活着；WebKit 也要有后续字节才交付前一段数据。

推送路径不放在 ``/sessions/`` 下：``/sessions/{session_id}`` 的路由会把 ``session-feed`` 当作 session_id
匹配后再报校验错误。
"""

import asyncio
import json
import time
from collections.abc import AsyncGenerator

from fastapi import Depends, Query
from fastapi.responses import StreamingResponse

from app.api.errors.not_found import not_found, session_not_found
from app.api.schemas import (
    DeleteSessionResponse,
    ForkSessionRequest,
    SessionObservationResponse,
    SessionResponse,
)
from app.app import app
from app.server_stopping import server_stopping
from app.service.conversation.session_context_service import SessionContextService
from app.service.depends import (
    get_session_context_service,
    get_session_feed,
    get_session_proposal_service,
    get_session_service,
)
from app.service.session.session_feed import CatalogChange, SessionFeed, SessionStatuses
from app.service.session.session_proposal_service import SessionProposalService
from app.service.session.session_service import SessionService

_HEARTBEAT_SECONDS = 2.0
_RECONCILE_SECONDS = 15.0


@app.get("/sessions/{session_id}/observation", response_model=SessionObservationResponse)
def observe_session(
    session_id: int,
    turn: int | None = Query(default=None, gt=0),
    context_service: SessionContextService = Depends(get_session_context_service),
) -> SessionObservationResponse:
    """会话观测：Session 的全部消息行与运行节点，或只看一个回合。"""

    with session_not_found():
        observation = context_service.observe_session(session_id, turn=turn)
    return SessionObservationResponse.from_observation(observation)


@app.get("/sessions/{session_id}")
def get_session(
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
        HTTPException: 当会话不存在时 404。

    副作用:
        无（仅读取）。
    """

    with session_not_found():
        session = session_service.get_session(session_id)
    return SessionResponse.from_record(session)


@app.post("/sessions/{session_id}/fork")
async def fork_session(
    session_id: int,
    payload: ForkSessionRequest,
    session_service: SessionService = Depends(get_session_service),
) -> SessionResponse:
    """从源 Session 的某条回复往后分叉：新 Session 继承到这条回复为止的上下文。"""

    with not_found("FORK_SOURCE_NOT_FOUND", "会话或所选回复不存在"):
        target = await session_service.fork_session(session_id, turn=payload.turn)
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

    with session_not_found():
        target = await asyncio.to_thread(proposals.start_proposed, session_id, tool_call_id)
    return SessionResponse.from_record(target)


@app.post("/sessions/{session_id}/read")
def mark_session_read(
    session_id: int,
    session_service: SessionService = Depends(get_session_service),
) -> dict[str, object]:
    """用户看过了这个会话的结果：清掉侧栏的未读标记（规则见 ``SessionService.mark_result_read``）。"""

    with session_not_found():
        session_service.mark_result_read(session_id)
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

    with session_not_found():
        deleted_session_ids = await session_service.delete_session_tree(
            session_id, with_children=with_children
        )
    return DeleteSessionResponse(
        session_id=session_id, deleted=True, deleted_session_ids=sorted(deleted_session_ids)
    )


@app.get("/session-feed/stream")
async def session_feed_stream(
    feed: SessionFeed = Depends(get_session_feed),
) -> StreamingResponse:
    """订阅全部 Session 的状态、删除与目录失效；断开连接只退订，不影响任何 Run。"""

    subscription = feed.subscribe(asyncio.get_running_loop())

    async def stream() -> AsyncGenerator[bytes, None]:
        try:
            statuses = await asyncio.to_thread(feed.statuses)
            yield _line({"type": "full", "sessions": _sessions(statuses)})
            last_full = time.monotonic()
            while True:
                try:
                    await asyncio.wait_for(subscription.changed.wait(), timeout=_HEARTBEAT_SECONDS)
                    batch = subscription.take()
                    if batch.removed:
                        yield _line({"type": "removed", "sessionIds": sorted(batch.removed)})
                    if batch.statuses:
                        yield _line({"type": "changed", "sessions": _sessions(batch.statuses)})
                    if batch.catalog:
                        yield _line(_catalog(batch.catalog))
                except TimeoutError:
                    if time.monotonic() - last_full >= _RECONCILE_SECONDS:
                        last_full = time.monotonic()
                        statuses = await asyncio.to_thread(feed.statuses)
                        yield _line({"type": "full", "sessions": _sessions(statuses)})
                    else:
                        yield _line({"type": "heartbeat"})
        finally:
            feed.unsubscribe(subscription)

    # 长连接：后端关闭时随通告结束，不等关闭时限（见 app.server_stopping）。
    return StreamingResponse(
        server_stopping.until(stream()),
        media_type="application/x-ndjson",
        headers={"Cache-Control": "no-store"},
    )


def _line(payload: dict[str, object]) -> bytes:
    return (json.dumps(payload, ensure_ascii=False, separators=(",", ":")) + "\n").encode()


def _sessions(statuses: SessionStatuses) -> dict[str, dict[str, object]]:
    return {
        str(session_id): {
            "executionStatus": status.execution_status,
            "awaitingDecisions": status.awaiting_decisions,
            "awaitingApprovals": status.awaiting_approvals,
            "unread": status.unread,
        }
        for session_id, status in statuses.items()
    }


def _catalog(change: CatalogChange) -> dict[str, object]:
    return {
        "type": "catalog",
        "workspaces": change.workspaces,
        "workspaceIds": sorted(change.workspace_ids),
    }
