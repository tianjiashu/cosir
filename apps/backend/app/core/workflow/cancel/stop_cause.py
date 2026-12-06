"""一次停止的发起方与原因（``StopCause``），以及它告诉模型的那句话。

为什么要有它：停止请求的入口（用户点卡片、立即发送、``terminal_stop``、Session 停止、上游收回）各自知道
「谁、为什么」，往下传的接口却只有「停 / 不停」，产出给模型的文字只能猜（「the user or the run」）或写死
「the user」，模型于是把用户的停止读成故障并重跑。入口声明原因、各登记表原样传递，文字只在这里拼。

文字 = 原因短语 + 停在哪个阶段（``StopPhase``）+ 按原因的下一步，一句话说完；新增原因只加一行短语，不为
每个工具各写一段说明。宿主侧（浏览器）的停止原因由宿主在错误消息里给出，不在这里枚举。
"""

from __future__ import annotations

from enum import StrEnum

from app.core.workflow.cancel.run_cancellation_registry import CancelReason


class StopPhase(StrEnum):
    """被停下时做到了哪一步：决定能不能断定「没有副作用」。"""

    # 还没执行（准入前、等批准时、启动前）。
    NOT_STARTED = "not_started"
    # 请求已交给对端（宿主、MCP 服务），对端可能已经执行。
    IN_FLIGHT = "in_flight"
    # 执行到一半（终端命令跑了一部分）。
    PARTIAL = "partial"
    # 只读的工作做到一半（搜索）：没有结果，也没有副作用。
    CUT_SHORT = "cut_short"

    @property
    def text(self) -> str:
        """这一阶段的说明短语；宿主自己给出原因时与它拼成一句（``host_error_observation``）。"""
        return _PHASES[self]


class StopCause(StrEnum):
    """停止的发起方与原因。"""

    # 用户在卡片或看板上停下这次调用。
    USER_STOPPED_CALL = "user_stopped_call"
    # 用户发了新消息（立即发送、新输入取代等批准）。
    USER_MESSAGE = "user_message"
    # 子 Agent 的批准显示在别的会话页上，那个页面来了新输入：它自己的上下文里看不到这条输入。
    USER_MESSAGE_ELSEWHERE = "user_message_elsewhere"
    # Agent 自己用 ``terminal_stop`` 停的。
    AGENT_STOPPED = "agent_stopped"
    # 用户停止整个 Session。
    USER_STOPPED_SESSION = "user_stopped_session"
    # 上游（派生方）收回这份工作：撤销委派、撤回回合。
    DERIVER_RECALLED = "deriver_recalled"
    # 用户撤回了发起它的回合：撤回范围内的调用移出上下文，这句话不会到模型面前，只用于日志。
    TURN_WITHDRAWN = "turn_withdrawn"
    SESSION_DELETED = "session_deleted"
    SHUTDOWN = "shutdown"

    @classmethod
    def of_session(cls, reason: CancelReason) -> StopCause:
        """Session 级取消信号的原因对应的停止原因。"""
        return _SESSION_CAUSES[reason]

    def describe(self, phase: StopPhase) -> str:
        """给模型的一句话：谁停的、停在哪一步、接下来怎么做。"""
        follow_up = _FOLLOW_UPS.get(self)
        sentence = f"{_CAUSES[self]}; {phase.text}."
        return f"{sentence} {follow_up}" if follow_up else sentence


_SESSION_CAUSES: dict[CancelReason, StopCause] = {
    "user": StopCause.USER_STOPPED_SESSION,
    "parent": StopCause.DERIVER_RECALLED,
    "yielded": StopCause.USER_MESSAGE_ELSEWHERE,
}

_CAUSES: dict[StopCause, str] = {
    StopCause.USER_STOPPED_CALL: "the user stopped this call",
    StopCause.USER_MESSAGE: "the user sent a new message",
    StopCause.USER_MESSAGE_ELSEWHERE: (
        "the user sent a new message in the conversation where your approval request was shown"
    ),
    StopCause.AGENT_STOPPED: "you stopped it",
    StopCause.USER_STOPPED_SESSION: "the user stopped this session",
    StopCause.DERIVER_RECALLED: "your deriver withdrew this work",
    StopCause.TURN_WITHDRAWN: "the user withdrew the turn that started it",
    StopCause.SESSION_DELETED: "this session is being deleted",
    StopCause.SHUTDOWN: "the app is shutting down",
}

_PHASES: dict[StopPhase, str] = {
    StopPhase.NOT_STARTED: "it did not run and had no effect",
    StopPhase.IN_FLIGHT: "the request had already been sent and may have taken effect; check the current state",
    StopPhase.PARTIAL: "it was stopped partway and may have had partial effects",
    StopPhase.CUT_SHORT: "it was cut short and changed nothing",
}

# 用户亲自停下的不要自己重做；其余（Agent 自己停、上游收回、关闭）不附。
# 被新消息打断：用户插话可能只是补充，也可能改了方向，系统分不出来，所以只陈述事实、默认原任务继续
# （同 Claude Code 的插话提示）；说「被取代 / 照新输入做」会让模型把补充读成新指令、丢掉原任务。
_FOLLOW_UPS: dict[StopCause, str] = {
    StopCause.USER_STOPPED_CALL: "Do not redo it unless the user asks.",
    StopCause.USER_STOPPED_SESSION: "Do not redo it unless the user asks.",
    StopCause.USER_MESSAGE: "Address the message and continue your task; rerun this call if it is still needed.",
    StopCause.USER_MESSAGE_ELSEWHERE: "Do not redo it unless asked.",
}
