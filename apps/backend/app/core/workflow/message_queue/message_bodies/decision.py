"""用户对等待决定的工具调用（HITL）作出的决定。"""

from typing import ClassVar, Literal

from openai.types.chat import ChatCompletionUserMessageParam

from app.core.workflow.message_queue.message_bodies.base import (
    EnqueuedMessageBody,
    SessionMessageKind,
    WakeScope,
)
from app.core.workflow.message_queue.message_bodies.rendering import escape_tags, render_time, tag
from app.models.message_context.message_metadata.user_message_metadata import UserMessageMetadata


class DecisionBody(EnqueuedMessageBody):
    """用户对一次等待决定的工具调用（HITL）作出的决定。

    决定作为消息交给模型，并入的同一事务把等待占位推到 ``completed``（见 ``prepare_input``）。
    用户主动作出的决定可以唤醒挂起的 Run；正常完成保留提问，之后的回答可开新 Run。停止或失败由
    actor 作废提问；决定恰在作废前入队也不保证有效，并入时必须复查等待占位，失效的只确认、不写入。

    工具声明了载荷（``ToolDefinition.decision_model``）时，决定入口校验后把载荷放进 ``data``、把
    工具渲染好的回执放进 ``reply``：正文在入队时定稿，渲染不必再读注册表；``data`` 只用于并入时
    补进占位的展示数据。
    """

    KIND: ClassVar[SessionMessageKind] = "decision"
    TAG: ClassVar[str] = "user_decision"
    PROMPT_GUIDE: ClassVar[str | None] = (
        "the user's own decision on the call it continues; `feedback`, if present, is in their "
        "own words."
    )
    PRIORITY: ClassVar[int] = 1
    DEFAULT_PROJECTED: ClassVar[bool] = False
    WAKE: ClassVar[WakeScope] = "new_or_active"
    tool_call_id: str
    tool_name: str
    decision: Literal["approve", "reject"]
    feedback: str | None = None
    data: dict[str, object] | None = None
    reply: str | None = None

    def answered_calls(self) -> frozenset[str]:
        return frozenset({self.tool_call_id})

    def render(self) -> tuple[ChatCompletionUserMessageParam, UserMessageMetadata]:
        if self.reply is not None:
            inner = escape_tags(self.reply, (self.TAG,))
        else:
            inner = f"decision: {self.decision}"
            if self.feedback:
                inner += f"\nfeedback: {escape_tags(self.feedback, (self.TAG,))}"
        content = tag(
            self.TAG,
            inner,
            {"time": render_time(), "tool_call_id": self.tool_call_id, "tool_name": self.tool_name},
        )
        return (
            ChatCompletionUserMessageParam(role="user", content=content),
            UserMessageMetadata(kind="decision", tool_call_id=self.tool_call_id),
        )
