"""唤醒矩阵：用真实的 ``Action.decide`` 逐格算出「这种消息到了、会话在这个状态，会发生什么」。

不手写结果：每一格都构造真实的消息体（``UserInputBody`` / ``AgentMessageBody`` / ...）与真实的 Run 记录，
交给 ``Action.decide``；额度用 ``AutoRunBudget.of`` 从一串真实 Run 记录算出，不直接写 ``exhausted=True``。
同时用 ``sys.settrace`` 记下这一格实际执行了 ``decide`` 与 ``SessionMessage.wakes`` 的哪几行，页面据此
高亮「走的是哪条判断」。

只能在后端的 Python 环境里运行（要导入 ``app``），由 ``build.py`` 调用。
"""

from __future__ import annotations

import sys
from dataclasses import dataclass
from datetime import datetime
from typing import Any

from app.core.workflow.auto_run_budget import AutoRunBudget
from app.core.workflow.dispatch_policy import Action, Deliver, StartRun, Stay, Wake
from app.core.workflow.message_queue.message_bodies.notice import (
    NOTICE_LEVELS,
    NOTICE_WAKE_SCOPES,
)
from app.core.workflow.message_queue.pending_messages import PendingMessages
from app.core.workflow.message_queue.session_message import (
    AgentMessageBody,
    BackgroundResultBody,
    DecisionBody,
    NoticeBody,
    RunLaunch,
    SessionMessage,
    UserInputBody,
)
from app.models.message_context.conversation_input import AgentReport, InputOrigin, MessageSource
from app.models.message_context.message_metadata.user_message_metadata import UserInputPresentation
from app.models.run.run_opener import PRINCIPAL_OPENERS, RunOpener
from app.models.run.run_record import RunRecord

_LAUNCH = RunLaunch(model_config_id="m1")
_AVAILABLE = frozenset({"m1"})
_MSG_ID = 101


def _run(status: str, opened_by: RunOpener = RunOpener.USER, run_id: int = 10) -> RunRecord:
    now = datetime.now()
    return RunRecord(
        id=run_id, session_id=1, status=status, opened_by=opened_by, created_at=now, updated_at=now,
        agent_id=_LAUNCH.agent_id, model_config_id=_LAUNCH.model_config_id,
    )


# ── 行：消息情形 ────────────────────────────────────────────────────────────

def _user(origin: InputOrigin | None = None) -> UserInputBody:
    if origin is None:
        return UserInputBody(text="…", launch=_LAUNCH, presentation=UserInputPresentation(text="…"))
    return UserInputBody.assignment("…", origin=origin, launch=_LAUNCH)


def _agent(ending: str | None) -> AgentMessageBody:
    report = None if ending is None else AgentReport(status="completed", ending=ending)
    return AgentMessageBody(
        text="…", launch=_LAUNCH, source=MessageSource(session_id=2, name="查根因", report=report)
    )


def _background(status: str) -> BackgroundResultBody:
    return BackgroundResultBody(
        tool_call_id="call-test", tool_name="execute_terminal", tool_result="…",
        ended_at="2026-01-01T00:00:00+00:00", placeholder_status=status,
    )


ROWS: list[dict[str, Any]] = [
    {"id": "user", "group": "输入", "label": "用户亲手发的消息", "who": "用户",
     "body": lambda: _user()},
    {"id": "delegated", "group": "输入", "label": "子 Agent 收到的任务说明", "who": "派生方（delegate_task / 给自己子 Agent 的 session_send）",
     "body": lambda: _user(InputOrigin(session_id=1, name="修登录 bug", relation="delegated"))},
    {"id": "started", "group": "输入", "label": "子会话收到的任务说明", "who": "提议方（start_session）",
     "body": lambda: _user(InputOrigin(session_id=1, name="修登录 bug", relation="started"))},
    {"id": "send", "group": "会话间", "label": "别的会话发来的消息", "who": "任意会话（session_send）",
     "body": lambda: _agent(None)},
    {"id": "final", "group": "会话间", "label": "下级汇报 · 最终", "who": "子 Agent / 子会话（Run 落定时）",
     "body": lambda: _agent("final")},
    {"id": "paused", "group": "会话间", "label": "下级汇报 · 已暂停", "who": "子 Agent / 子会话（Run 落定时）",
     "body": lambda: _agent("paused")},
    {"id": "interim", "group": "会话间", "label": "下级汇报 · 中间", "who": "子 Agent / 子会话（Run 落定时）",
     "body": lambda: _agent("interim")},
    {"id": "bg_done", "group": "后台", "label": "后台命令跑完了", "who": "后台命令登记表",
     "body": lambda: _background("completed")},
    {"id": "bg_cancel", "group": "后台", "label": "后台命令被单独停止", "who": "用户点了这条命令的停止",
     "body": lambda: _background("cancelled")},
    {"id": "decision", "group": "拍板", "label": "用户作答 / 批准 / 驳回", "who": "用户（提问卡、审批卡）",
     "body": lambda: DecisionBody(tool_call_id="call-ask", tool_name="ask_user", decision="approve")},
]

# 通知的中文名与「谁、何时发出」；唤醒范围与级别从源码的两张表读，不抄在这里。
NOTICE_NAMES: dict[str, tuple[str, str]] = {
    "fork_handover": ("分叉 / 开出时的交接说明", "分叉或开出子会话时写入新会话"),
    "backend_restarted": ("后端重启了", "重启恢复（RecoverService）"),
    "derived_session_stopped": ("下级被用户停止", "下级 Run 落定点或空闲停止（reporting）"),
    "decision_expired": ("提问 / 审批作废了", "Run 被停止或失败后（actor 落定点）"),
    "input_withdrawn": ("打断过工作的输入被撤回", "用户删除还没并入的输入（actor）"),
    "withdrawn_proposal_settled": ("已撤回回合里开出的子会话做完了", "子会话 Run 落定（reporting）"),
    "configuration_proposal_settled": ("用户放弃了配置提议", "配置提议卡的「不要」"),
    "tool_availability": ("可用工具变了", "驱动开始时推导"),
    "open_items": ("还有没了结的事项", "驱动开始时推导"),
    "finish_reminder": ("停下前提醒还有事没了结", "模型节点当场推导"),
    "configuration_changed": ("配置变了", "每次模型请求前推导"),
    "terminal_permissions": ("终端权限变了", "每次模型请求前推导"),
    "read_files_changed": ("读过的文件变了", "每次模型请求前推导"),
    "mcp_signed_in": ("MCP 服务登录好了", "每次模型请求前推导"),
    "previous_run_ended": ("上一回合被停止了", "驱动开始时推导"),
    "model_continuation": ("输出被截断，请续写", "模型节点当场投"),
}
assert set(NOTICE_NAMES) == set(NOTICE_WAKE_SCOPES), "通知种类变了：更新 NOTICE_NAMES"

for kind, (label, who) in NOTICE_NAMES.items():
    ROWS.append({
        "id": f"n_{kind}", "group": "系统通知", "label": label, "who": who, "notice": kind,
        "level": NOTICE_LEVELS[kind],  # type: ignore[index]
        "body": (lambda k=kind: NoticeBody(content="…", notice_kind=k)),
    })


# ── 列：会话状态 ────────────────────────────────────────────────────────────

_AUTO8 = [_run("completed", RunOpener.AGENT, run_id=10 + i) for i in range(AutoRunBudget.LIMIT)]
_STOPPED = [_run("cancelled", RunOpener.USER)]
_FRESH = [_run("completed", RunOpener.USER)]

COLUMNS: list[dict[str, Any]] = [
    {"id": "driving", "label": "运行中", "sub": "有执行者", "phase": "driving",
     "current": _run("running"), "latest": None, "owes": False},
    {"id": "suspended", "label": "挂起", "sub": "Run 在等", "phase": "suspended",
     "current": _run("suspended"), "latest": None, "owes": False},
    {"id": "idle", "label": "空闲", "sub": "主会话 / 子会话", "phase": "idle",
     "current": _FRESH[0], "latest": _FRESH, "owes": False},
    {"id": "idle_owes", "label": "空闲", "sub": "子 Agent（欠汇报）", "phase": "idle",
     "current": _FRESH[0], "latest": _FRESH, "owes": True},
    {"id": "idle_held", "label": "空闲 · 额度用完", "sub": "主会话 / 子会话", "phase": "idle",
     "current": _AUTO8[0], "latest": _AUTO8, "owes": False},
    {"id": "idle_owes_held", "label": "空闲 · 额度用完", "sub": "子 Agent（欠汇报）", "phase": "idle",
     "current": _AUTO8[0], "latest": _AUTO8, "owes": True},
]


# ── 计算 ────────────────────────────────────────────────────────────────────

@dataclass
class _Tracer:
    """记下指定函数实际执行过的行号（只跟踪这几个代码对象，不碰别的）。"""

    targets: dict[Any, str]
    lines: dict[str, set[int]]

    def __call__(self, frame, event, arg):  # noqa: ANN001
        name = self.targets.get(frame.f_code)
        if name is None:
            return None

        def local(frame, event, arg):  # noqa: ANN001
            if event == "line":
                self.lines[name].add(frame.f_lineno)
            return local

        if event == "call":
            self.lines[name].add(frame.f_lineno)
        return local


_TRACED = {
    Action.decide.__func__.__code__: "decide",
    SessionMessage.wakes.__code__: "wakes",
    PendingMessages.from_principal.__func__.__code__: "from_principal",
    PendingMessages.opener.__code__: "from_principal",
}


def _describe(action: Action) -> dict[str, Any]:
    if isinstance(action, Deliver):
        return {"kind": "deliver", "text": "投进 mailbox", "detail": "下一次模型请求前并入正在跑的 Run"}
    if isinstance(action, Wake):
        return {"kind": "wake", "text": "唤醒", "detail": "挂起的同一个 Run 继续（suspended → running）"}
    if isinstance(action, StartRun):
        principal = action.opened_by in PRINCIPAL_OPENERS
        return {
            "kind": "start" if principal else "start_auto",
            "text": "开新 Run" if principal else "开新 Run · 自动",
            "detail": f"opened_by = {action.opened_by.value}"
            + ("（主人开的，额度重置）" if principal else "（计入连续自动 Run 额度）"),
            "opened_by": action.opened_by.value,
        }
    assert isinstance(action, Stay)
    if action.held:
        return {"kind": "held", "text": "扣着等主人", "detail": "Stay(held=True)：消息留在队列，等主人下次开口一并并入"}
    return {"kind": "stay", "text": "不动", "detail": "Stay()：消息留在队列，随下一次推进并入"}


def compute() -> dict[str, Any]:
    # 额度两种成因：列用「连续 8 个自动 Run」算；「上个 Run 被停止」逐格另算一遍，判定须相同（见下）。
    assert AutoRunBudget.of(_AUTO8).exhausted and AutoRunBudget.of(_STOPPED).exhausted
    assert not AutoRunBudget.of(_FRESH).exhausted
    cells: dict[str, dict[str, Any]] = {}
    for row in ROWS:
        for col in COLUMNS:
            message = SessionMessage.of(row["body"](), message_id=_MSG_ID)
            budget = AutoRunBudget.of(col["latest"]) if col["latest"] is not None else AutoRunBudget(exhausted=False)
            tracer = _Tracer(_TRACED, {name: set() for name in _TRACED.values()})
            sys.settrace(tracer)
            try:
                action = Action.decide(
                    col["phase"], col["current"], PendingMessages.of([message]), [message],
                    _AVAILABLE, budget, owes_report=col["owes"],
                )
            finally:
                sys.settrace(None)
            cell = _describe(action)
            if col["latest"] is _AUTO8:
                # 另一种成因（上一个 Run 被停止）在同一格必须得出同样的判定，页面脚注据此只画一列。
                other = Action.decide(
                    col["phase"], _STOPPED[0], PendingMessages.of([message]), [message],
                    _AVAILABLE, AutoRunBudget.of(_STOPPED), owes_report=col["owes"],
                )
                assert _describe(other)["kind"] == cell["kind"], f"额度两种成因判定不同：{row['id']}|{col['id']}"
            cell["trace"] = {name: sorted(lines) for name, lines in tracer.lines.items()}
            cell["action"] = repr(action)
            cells[f"{row['id']}|{col['id']}"] = cell
    rows = []
    for row in ROWS:
        body = row["body"]()
        rows.append({
            k: v for k, v in row.items() if k != "body"
        } | {
            "wake_scope": body.wake_scope(),
            "body_class": type(body).__name__,
            "principal": PendingMessages.from_principal(SessionMessage.of(body, message_id=1)),
            "opener": (PendingMessages.opener(SessionMessage.of(body, message_id=1)).value
                       if isinstance(body, (UserInputBody, AgentMessageBody)) else None),
        })
    cols = [{k: v for k, v in col.items() if k in ("id", "label", "sub", "phase", "owes")}
            | {"exhausted": col["latest"] is not None and AutoRunBudget.of(col["latest"]).exhausted}
            for col in COLUMNS]
    return {"rows": rows, "cols": cols, "cells": cells, "limit": AutoRunBudget.LIMIT}


if __name__ == "__main__":
    data = compute()
    for row in data["rows"]:
        print(f"{row['label'][:16]:<16} {row['wake_scope']:<14}",
              " | ".join(data["cells"][f"{row['id']}|{c['id']}"]["text"] for c in data["cols"]))
