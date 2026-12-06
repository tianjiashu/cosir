"""Conversation Transport 的途中 Agent 消息 part。"""

from typing import Literal

from typing_extensions import TypedDict


class ConversationStateReport(TypedDict):
    """派生 Session 的汇报：它的 Run 以什么结局落定，以及之后还会怎样（``interim`` 还会再汇报、``final`` 结论、
    ``paused`` 名下工作仍在跑但它不会自己继续，见领域 ``ReportEnding``）。"""

    status: Literal["completed", "failed"]
    ending: Literal["interim", "final", "paused"]


class ConversationStateMessageSource(TypedDict):
    """Agent 消息的发送方：前端据 ``sessionId`` 跳到来源 Session；``name`` 是发送时的显示名；``report``
    非空时这条消息是来源的汇报（见领域 ``MessageSource``）。"""

    sessionId: int
    name: str
    report: ConversationStateReport | None


class ConversationStateAgentMessagePart(TypedDict):
    """来信（Agent 消息）：回复里的一段，从不开回合；Run 由它开出时它是这一回合回复的第一段（回合由 Run 的
    第一行开启，规则只在 ``RuntimeMessageContextManager._opens_turn``）。``id`` 是入队消息 id，与 user 消息同一编码，
    消费投影据它去重。
    """

    type: Literal["agent-message"]
    id: str
    text: str
    source: ConversationStateMessageSource
