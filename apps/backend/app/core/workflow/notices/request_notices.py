"""每次模型请求前推导的通知：提问作废、终端权限、配置变化、读过的文件变化、用户登录了 MCP 服务。

这几项在驱动中途也会变、下一步就该让模型知道，所以 prepare_input 每次请求前都调用一次（取通知之前），
推出的通知与本批其余通知合成一条写入。比对基准都取上下文里模型实际看到的那条通知，不取进程内记忆。

与 ``drive_notices`` 不同，这里有一项带副作用：提问作废会先把占位推到 ``cancelled`` 并发卡片事件
（规则在 ``user_decision.decision_expiry``），通知随后才写入，两步不同事务；其余两项只读。
"""

from __future__ import annotations

from collections import Counter
from pathlib import Path

from app.core.context.prompt_sources.source import SourceContext
from app.core.context.prompt_sources.view import PromptSourceView
from app.core.permission.writable_root import absolute as absolute_writable_root
from app.core.tool.file_change_notices import file_change_notices
from app.core.workflow.execution_state.execution_scope import _message_context, _runtime_context
from app.core.workflow.message_queue.message_bodies.notice import NoticeBody
from app.core.workflow.user_decision.decision_expiry import expire_on_user_input
from app.models.message_context.message_metadata.user_message_metadata import (
    TerminalPermissionBaseline,
)
from app.models.terminal_permissions import sandbox_has_private_loopback
from app.models.terminal_sandbox_grants import TerminalSandboxGrants
from app.service import depends as service_depends
from app.service.configuration.mcp.configuration import MCPConfigurationError, visible_servers
from app.service.configuration.mcp.configuration_view import MCPServerEntry
from app.service.configuration.terminal_sandbox_grants import grants_in_effect


def request_notices(step_id: str) -> list[NoticeBody]:
    """本次模型请求前应投递的通知，按作废 → 终端权限 → 配置 → 文件 → MCP 登录的顺序；工作线程执行。"""
    notices = expire_on_user_input(step_id)
    for notice in (
        _terminal_permissions(),
        _configuration_changed(),
        _read_files_changed(),
        _mcp_signed_in(),
    ):
        if notice is not None:
            notices.append(notice)
    return notices


def _configuration_changed() -> NoticeBody | None:
    """当前配置相对 Agent 已看到的基准有变化时给一条净差异通知；告知后的全部条目随通知落库成为新基准。

    系统提示词创建时固化，之后子 Agent、MCP、Skill、AGENTS.md、Agent 预设或回复语言再变，Agent 都看不到。
    投影与提示词生成同源（``PromptSourceView``），基准取自上下文（``prompt_source_baseline``）。

    - 每次请求前对账而不是只在驱动开始时：运行中改了 AGENTS.md，下一步就该生效。读盘的来源按文件签名
      缓存（``prompt_sources.cache``），签名没变时只是几次 stat；工作区指令文件每次驱动定位一次。
    - 不唤醒、不开新 Run（``NOTICE_WAKE_SCOPES``）：空闲的 Session 等下次推进时再对账，只说净差异。
    - 子 Agent、分叉 Session 走同一条路：哪些来源适用由 Session 固化的工具名与本次驱动的 Agent 决定；
      驱动中途改了预设，下一次驱动才会告知。
    """
    rc = _runtime_context()
    view = PromptSourceView.collect(
        SourceContext(
            rc.workspace.root_path,
            frozenset(rc.session_space.session_tool_names),
            rc.agent,
            rc.workspace_instruction,
            rc.session_space.session_deferred_schemas,
        )
    )
    content = view.describe_changes(_message_context().prompt_source_baseline)
    if not content:
        return None
    return NoticeBody(
        content=content, notice_kind="configuration_changed", prompt_sources=view.baseline()
    )


def _read_files_changed() -> NoticeBody | None:
    """读过的文件在读之后被别人改了就给一条通知；基准是上下文里最近一条同类通知的清单。"""
    context = _message_context()
    latest = context.latest_notice("read_files_changed")
    baseline = (latest[1].stale_reads or []) if latest is not None else []
    return file_change_notices().notice(
        _runtime_context().session.id, context.visible_tool_facts(), baseline
    )


def _mcp_signed_in() -> NoticeBody | None:
    """之前因需要登录而调用失败的 MCP 服务，用户已经登录了：告诉 Agent 可以重试（登录是用户做的事，它看不到）。

    事实是上下文里调用结果的 ``mcp_sign_in``（撤回移出的不算、分叉继承的算），按服务数失败次数；基准是最近一条
    同类通知记下的次数，失败次数比基准多、且服务此刻可用的才说，所以同一次登录只说一次，令牌再过期、再登录时
    再说一次。服务被删、停用或还没登录都不说：卡片上看得到，Agent 下次调用会得到原因。
    本机 MCP 配置读不了时不说（调用时会得到配置有误的错误）。
    """

    context = _message_context()
    failures = Counter(
        facts.mcp_sign_in.key for facts in context.visible_tool_facts() if facts.mcp_sign_in is not None
    )
    if not failures:
        return None
    latest = context.latest_notice("mcp_signed_in")
    told = (latest[1].mcp_sign_ins or {}) if latest is not None else {}
    waiting = {key for key, count in failures.items() if count > told.get(key, 0)}
    if not waiting:
        return None
    try:
        entries = MCPServerEntry.for_servers(visible_servers(_runtime_context().workspace.root_path))
    except MCPConfigurationError:
        return None
    signed_in = {
        key: entry.server.name
        for entry in entries
        if (key := f"{entry.server.scope.kind}:{entry.server.name}") in waiting and entry.status == "available"
    }
    if not signed_in:
        return None
    reported = {**told, **{key: failures[key] for key in signed_in}}
    return NoticeBody(
        notice_kind="mcp_signed_in",
        content=f"The user signed in to MCP server {', '.join(sorted(signed_in.values()))}; retry the calls "
        "that needed it if they are still needed.",
        mcp_sign_ins=reported,
    )


def _terminal_permissions() -> NoticeBody | None:
    """有效终端权限、可写根或生效的用户放行与模型上次被告知的不同时说明（用户随时可改，下一条命令生效）。

    三者都取执行时的同一来源（``SessionService.effective_terminal_mode``、``core.permission.writable_root``、
    ``grants_in_effect``），基准是上下文里最近一条同类通知：没变就不说，跨 Run 也不重发。
    """
    rc = _runtime_context()
    mode = service_depends.get_session_service().effective_terminal_mode(rc.session.id)
    root = absolute_writable_root(Path(rc.workspace.root_path), rc.session.extra.writable_root)
    grants = grants_in_effect() if mode == "request_approval" else TerminalSandboxGrants()
    baseline = TerminalPermissionBaseline(mode=mode, writable_root=str(root), grants=grants)
    latest = _message_context().latest_notice("terminal_permissions")
    if latest is not None and latest[1].terminal_permission == baseline:
        return None
    content = (
        f"Terminal permissions now: {mode}. Base writable root: {root}. "
        "Your session scratch is also writable. "
        + (
            "Commands run with the current OS user permissions without a terminal sandbox. "
            if mode == "full_access"
            else "Commands run in an OS sandbox with IP networking off"
            + (
                ", except a private loopback: servers a command starts are reachable on 127.0.0.1, services "
                "already running on the user's machine are not"
                if sandbox_has_private_loopback()
                else ""
            )
            + ". For anything beyond it, set escalation "
            "on execute_terminal and say why in intent; the user must approve this exact command. "
            + _granted(grants)
        )
        + "The user can change this at any time; you are told when it changes, and it applies to your next "
        "command. Approval never automatically reruns a failed command. Check partial effects before retrying. "
        "This mode affects Agent commands only; file tools, browser, MCP and user terminals have their own boundaries."
    )
    return NoticeBody(notice_kind="terminal_permissions", content=content, terminal_permission=baseline)


def _granted(grants: TerminalSandboxGrants) -> str:
    """用户放行的目标不必提权；没有放行时不说。"""
    items = [
        *(f"Mach service {name}" for name in grants.mach_services),
        *(f"Unix socket {path}" for path in grants.unix_sockets),
        *(["localhost"] if grants.localhost else []),
        *(["Apple Events (other apps)"] if grants.apple_events else []),
    ]
    return f"The user granted these without escalation: {', '.join(items)}. " if items else ""
