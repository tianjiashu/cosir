"""终端面板 HTTP 路由：可用 shell、活跃会话计数、用户新建与关闭会话。

会话的画面、输入与尺寸走每会话 WebSocket（``terminal_stream_api``），会话列表走 Transport
snapshot；本模块只做 wire 映射与错误映射；shell 清单与活跃计数直接读 ``available_session_shells``
与终端服务，新建 / 关闭的编排在 ``UserTerminalService``。阻塞调用（探测 shell、启动
worker、清理进程树）放进工作线程，不占事件循环。

Session 不存在 404 ``SESSION_NOT_FOUND``；终端领域错误（``TerminalError``）与 Session 类型冲突都是
``RequestRejected``，由全局处理器按类别映射（会话不存在或不属于该 Session 404，容量、状态与类型冲突 409，
shell 不可用 400，worker 不可用 503）。
"""

import asyncio

from app.api.errors.not_found import session_not_found
from app.api.schemas.request.CreateTerminalSessionRequest import CreateTerminalSessionRequest
from app.api.schemas.response.TerminalSessionsResponse import (
    CreateTerminalSessionResponse,
    TerminalActiveCountResponse,
    TerminalShellsResponse,
)
from app.app import app
from app.service.depends import get_terminal_session_service
from app.service.terminal.user_terminal_service import UserTerminalService
from app.tools.terminal_runtime.permissions.sandbox_capability import (
    SandboxCapability,
    worker_sandbox,
)
from app.tools.terminal_runtime.session.shell_resolver import available_session_shells

_service = UserTerminalService()


@app.get("/terminal/shells", response_model=TerminalShellsResponse)
async def list_terminal_shells() -> TerminalShellsResponse:
    """列出当前宿主可用的 shell 与集成支持。"""

    shells = await asyncio.to_thread(available_session_shells)
    return TerminalShellsResponse(shells=shells)


@app.get("/terminal/sessions/active-count", response_model=TerminalActiveCountResponse)
async def count_active_terminal_sessions() -> TerminalActiveCountResponse:
    """全进程活跃会话数（不区分 Session）；桌面宿主退出前据此提醒。"""

    count = await asyncio.to_thread(get_terminal_session_service().active_session_count)
    return TerminalActiveCountResponse(count=count)


@app.post(
    "/sessions/{session_id}/terminal/sessions",
    response_model=CreateTerminalSessionResponse,
)
async def create_terminal_session(
    session_id: int,
    body: CreateTerminalSessionRequest,
) -> CreateTerminalSessionResponse:
    """用户为侧栏会话新建终端会话；会话摘要随 snapshot 推送。"""

    with session_not_found():
        terminal_session_id = await asyncio.to_thread(
            _service.start_user_session, session_id, shell=body.shell
        )
    return CreateTerminalSessionResponse(terminal_session_id=terminal_session_id)


@app.delete("/sessions/{session_id}/terminal/sessions/{terminal_session_id}")
async def close_terminal_session(session_id: int, terminal_session_id: str) -> dict[str, object]:
    """关闭本 Session 的一个终端会话；会话不存在或不属于该 Session 时 404。"""

    await asyncio.to_thread(_service.close_session, session_id, terminal_session_id)
    return {}


@app.get("/terminal/sandbox", response_model=SandboxCapability)
async def terminal_sandbox_capability() -> SandboxCapability:
    """本机沙箱能力；探测还在跑就等它出结论，所以不会返回「探测中」，前端不用轮询。"""
    return await asyncio.to_thread(worker_sandbox.settle)
