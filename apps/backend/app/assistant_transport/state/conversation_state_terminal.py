"""snapshot ``terminal`` 组的 Transport 契约：本会话的终端权限、交互终端会话与待决的执行批准。

- ``permissionMode`` 投影自 ``sessions.terminal_permission_mode``（随时可切、下一条命令生效，选择器只读它）。
- ``sessions`` 的事实源是进程内的 ``TerminalSessionService``（``session_runtimes`` 各会话的 ``snapshot()``，由
  :func:`to_terminal_session` 映射成 camelCase 条目）：会话不持久化、不跨后端重启，所以列表不从 canonical
  记录重建，只在 snapshot 物化与会话变化通知时整表读取。终端画面与输入标记的实时细节走每会话 WebSocket，
  这里只给终端面板的标签栏与生命周期所需的摘要。
- ``approvals`` 是进程内的单次批准登记（``core/tool/terminal_approval``）：等用户裁决的原终端调用，不携带可跨
  重启执行的作业，重启即空。
"""

from __future__ import annotations

from typing import TYPE_CHECKING, Literal, cast, get_args

from typing_extensions import TypedDict

from app.assistant_transport.state.wire_shape import (
    as_shape,
    require_bool,
    require_int,
    require_list,
    require_non_empty_str,
    require_one_of,
    require_str,
)
from app.models.terminal_permissions import TerminalEscalation, TerminalPermissionMode

if TYPE_CHECKING:
    from app.tools.terminal_runtime.session.session_runtime import TerminalSessionSnapshot

TerminalSessionStatus = Literal["starting", "running", "exited", "closed", "failed"]
TerminalSessionIntegration = Literal["starting", "ready", "unavailable", "off"]


class ConversationTerminalSession(TypedDict):
    """一个终端会话的摘要；活跃会话在前、按创建时间排序，已结束会话只保留最近若干个。"""

    terminalSessionId: str
    shellKind: str
    status: TerminalSessionStatus
    endReason: str | None
    exitCode: int | None
    integration: TerminalSessionIntegration
    # 集成跟踪到有命令正在执行（started 之后、returned 之前）；无集成时恒为 False，不代表空闲。
    commandRunning: bool
    # Agent 填入的命令还停在提示符上、用户没碰过：前端据此展开终端面板、页头提示「等你回车」。
    prefillPending: bool
    createdAt: str


class ConversationTerminalApproval(TypedDict):
    """一条等用户裁决的终端批准；``origin*`` 是发起它的会话（子 Agent 的批准显示在最近的面向用户的会话上）。"""

    id: str
    originSessionId: int
    toolCallId: str
    command: str
    shell: str
    cwd: str
    intent: str
    escalation: TerminalEscalation
    originTitle: str


class ConversationStateTerminal(TypedDict):
    permissionMode: TerminalPermissionMode
    sessions: list[ConversationTerminalSession]
    approvals: list[ConversationTerminalApproval]


_STATUSES = frozenset(get_args(TerminalSessionStatus))
_INTEGRATIONS = frozenset(get_args(TerminalSessionIntegration))
_PERMISSION_MODES = frozenset(get_args(TerminalPermissionMode))
_ESCALATIONS = frozenset(get_args(TerminalEscalation))


def to_terminal_session(session: TerminalSessionSnapshot) -> ConversationTerminalSession:
    """把终端运行时的会话快照映射成 Transport 条目。

    取值词表由 ``validate_terminal_sessions`` 守。
    """

    return ConversationTerminalSession(
        terminalSessionId=session.terminal_session_id,
        shellKind=session.shell_kind,
        status=cast(TerminalSessionStatus, session.status),
        endReason=session.end_reason,
        exitCode=session.exit_code,
        integration=cast(TerminalSessionIntegration, session.integration),
        commandRunning=session.command_running,
        prefillPending=session.prefill_pending,
        createdAt=session.created_at.isoformat(),
    )


def validate_terminal_sessions(value: object) -> None:
    """精确校验 ``terminal.sessions``：字段集合、取值词表与会话身份唯一。

    异常:
        ValueError: 任一条目不满足契约（字段缺失或多余、取值越界、``terminalSessionId`` 重复）。
    """

    seen: set[str] = set()
    for entry in require_list(value, "snapshot terminal sessions"):
        session = as_shape(entry, ConversationTerminalSession, "snapshot terminal session entry")
        terminal_session_id = require_non_empty_str(session["terminalSessionId"], "terminal session terminalSessionId")
        if terminal_session_id in seen:
            raise ValueError("snapshot contains duplicate terminal terminalSessionId")
        seen.add(terminal_session_id)
        require_str(session["shellKind"], "terminal session shellKind")
        require_str(session["createdAt"], "terminal session createdAt")
        require_one_of(session["status"], _STATUSES, "terminal session status")
        require_one_of(session["integration"], _INTEGRATIONS, "terminal session integration")
        require_bool(session["commandRunning"], "terminal session commandRunning")
        require_bool(session["prefillPending"], "terminal session prefillPending")
        require_str(session["endReason"], "terminal session endReason", nullable=True)
        require_int(session["exitCode"], "terminal session exitCode", nullable=True)


def validate_terminal_approvals(value: object) -> None:
    """精确校验 ``terminal.approvals``：字段集合与 id 非空唯一（卡片按它作 key）。"""

    seen: set[str] = set()
    for item in require_list(value, "terminal approvals"):
        row = as_shape(item, ConversationTerminalApproval, "terminal approval")
        for field in ("id", "toolCallId", "command", "shell", "cwd", "intent", "originTitle"):
            require_str(row[field], f"terminal approval {field}")
        require_one_of(row["escalation"], _ESCALATIONS, "terminal approval escalation")
        require_int(row["originSessionId"], "terminal approval origin", minimum=1)
        if not row["id"] or row["id"] in seen:
            raise ValueError("terminal approval ids must be unique and nonempty")
        seen.add(row["id"])


def validate_terminal(value: object) -> None:
    """精确校验 snapshot 的 ``terminal`` 组。

    异常:
        ValueError: 不满足契约。
    """

    terminal = as_shape(value, ConversationStateTerminal, "snapshot terminal")
    require_one_of(terminal["permissionMode"], _PERMISSION_MODES, "snapshot terminal permissionMode")
    validate_terminal_sessions(terminal["sessions"])
    validate_terminal_approvals(terminal["approvals"])
