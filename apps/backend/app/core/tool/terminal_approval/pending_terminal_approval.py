"""一次待批准请求这份事实：登记前的让位判定、在原调用内等待决定、被新输入取代，以及给 snapshot 与状态
推送的只读视图。

批准显示在最近的面向用户的会话上（子 Agent 没有界面，见 ``SessionService.display_session_id``）。
登记时的判定（:meth:`PendingTerminalApproval.admit`）与新输入的投递在显示会话的闸门内串行，所以两者谁先谁后
是确定的：新输入先到，登记处就不登记、直接让位；新输入后到，由
:meth:`PendingTerminalApproval.supersede` 撤销页面上的全部批准。

子 Agent 没有新输入来接替它，让位或被撤销时停下它这次驱动，免得模型换个说法再申请；已启动的独立
后台工作不收回。用户停止与删除不经这里（见 ``TerminalApprovalRegistry.cancel_originated``）。

用户撤回输入同样在显示会话的闸门内（``SessionActor.withdraw_input``），所以闸门内看到的 mailbox 副本
就是仍在队列里的输入。显示会话自己的审批让位时把输入记为「已打断」（``mark_interrupted_work``），撤回时
模型才知道这次审批为什么没了；子 Agent 的不记，它的模型看不到父页面上那条输入。
"""

from __future__ import annotations

from dataclasses import dataclass, field
from threading import Event
from typing import Literal

from app.core.workflow.cancel.stop_cause import StopCause
from app.core.workflow.cancel.tool_call_cancellation_registry import call_stop_cause
from app.models.terminal_permissions import TerminalEscalation


@dataclass
class PendingTerminalApproval:
    request_id: str
    origin_session_id: int
    display_session_id: int
    run_id: int
    tool_call_id: str
    command: str
    shell: str
    cwd: str
    intent: str
    # 用户批的是哪一档：审批卡按它说清这条命令会得到什么（沙箱内加网络与写入，还是完全不进沙箱）。
    escalation: TerminalEscalation
    # 发起会话的名字：子 Agent 的批准显示在父会话页上，卡片写它的名字而不是 id。
    origin_title: str
    ready: Event = field(default_factory=Event)
    decision: Literal["approve", "reject", "cancelled"] | None = None
    # 批准没等到决定的原因：原调用按它告诉模型谁撤的、接下来怎么做（``StopCause.describe``）。
    cancel_cause: StopCause | None = None

    @classmethod
    def admit(
        cls,
        *,
        origin_session_id: int,
        run_id: int,
        tool_call_id: str,
        command: str,
        shell: str,
        cwd: str,
        intent: str,
        escalation: TerminalEscalation,
    ) -> PendingTerminalApproval:
        """工具线程为原调用登记批准；让位时返回已收尾的请求（不登记、不进视图）。

        判定与用户输入的投递在显示会话的闸门内串行，所以两者谁先谁后是确定的。
        """
        # 方法内导入：``session_runtime`` 物化 space 时会装配 actor，actor 又依赖本模块；
        # registry 反过来依赖本类，模块级互相导入会成环。
        from app.core.tool.terminal_approval.terminal_approval_registry import terminal_approvals
        from app.service import depends as service_depends
        from app.session_runtime.session_runtime_space_registry import session_runtime_spaces

        sessions = service_depends.get_session_service()
        display_id = sessions.display_session_id(origin_session_id)
        origin_title = sessions.get_session(origin_session_id).title
        request = cls(
            request_id="",
            origin_session_id=origin_session_id,
            display_session_id=display_id,
            run_id=run_id,
            tool_call_id=tool_call_id,
            command=command,
            shell=shell,
            cwd=cwd,
            intent=intent,
            escalation=escalation,
            origin_title=origin_title,
        )
        space = session_runtime_spaces.get_or_create(display_id)
        with space.operation():
            stopped = call_stop_cause(origin_session_id, tool_call_id)
            if stopped is not None:
                return request.yielded(stopped)
            # mailbox 只在驱动期间有内容（驱动收尾即清空）：这里看到的就是尚未并入的新输入。
            inputs = space.mailbox.user_input_ids()
            if inputs:
                if display_id == origin_session_id:
                    service_depends.get_session_message_queue().mark_interrupted_work(
                        display_id, inputs
                    )
                    return request.yielded(StopCause.USER_MESSAGE)
                session_runtime_spaces.get_or_create(origin_session_id).actor.request_cancel_drive(
                    run_id
                )
                return request.yielded(StopCause.USER_MESSAGE_ELSEWHERE)
            return terminal_approvals.request(
                origin_session_id=origin_session_id,
                display_session_id=display_id,
                run_id=run_id,
                tool_call_id=tool_call_id,
                command=command,
                shell=shell,
                cwd=cwd,
                intent=intent,
                escalation=escalation,
                origin_title=origin_title,
            )

    def await_decision(self) -> PendingTerminalApproval:
        """在原调用内等到决定（或让位、被撤销），返回收尾后的自己；不重发命令。阻塞，工具线程调用。

        等待期间轮询这次调用的点名停止（工具信号只由工具自己轮询，见 ``tool_call_cancellation_registry``）；
        异常退出时撤下批准卡，不留无人等待的请求（正常决定后撤下是空操作）。
        """
        from app.core.tool.terminal_approval.terminal_approval_registry import terminal_approvals

        try:
            while not self.ready.wait(0.1):
                stopped = call_stop_cause(self.origin_session_id, self.tool_call_id)
                if stopped is not None:
                    terminal_approvals.cancel(self, stopped)
            return self
        finally:
            terminal_approvals.discard(self)

    @staticmethod
    def supersede(display_session_id: int) -> bool:
        """用户输入已投进这个页面所属会话：撤销页面上的全部批准，原调用以取消收尾；返回是否撤销了这个
        会话自己的批准（调用方据此把输入记为「已打断」，子 Agent 的不算，理由见模块说明）。

        调用方持显示会话闸门、在事件循环上。子 Agent 的批准先停它所属的驱动、再解除等待，迟到的停止
        不误伤后来的 Run。
        """
        from app.core.tool.terminal_approval.terminal_approval_registry import terminal_approvals
        from app.session_runtime.session_runtime_space_registry import session_runtime_spaces

        own = False
        for request in terminal_approvals.displayed(display_session_id):
            if request.origin_session_id != display_session_id:
                origin = session_runtime_spaces.get_or_create(request.origin_session_id)
                origin.actor.cancel_drive(request.run_id)
                terminal_approvals.cancel(request, StopCause.USER_MESSAGE_ELSEWHERE)
            else:
                own = True
                terminal_approvals.cancel(request, StopCause.USER_MESSAGE)
        return own

    def yielded(self, cause: StopCause) -> PendingTerminalApproval:
        """没登记就让位了：以「已取消」收尾，原调用照常按取消原因说明，不进视图。"""
        self.decision = "cancelled"
        self.cancel_cause = cause
        self.ready.set()
        return self

    def view(self) -> dict[str, object]:
        return {
            "id": self.request_id,
            "originSessionId": self.origin_session_id,
            "toolCallId": self.tool_call_id,
            "command": self.command,
            "shell": self.shell,
            "cwd": self.cwd,
            "intent": self.intent,
            "escalation": self.escalation,
            "originTitle": self.origin_title,
        }
