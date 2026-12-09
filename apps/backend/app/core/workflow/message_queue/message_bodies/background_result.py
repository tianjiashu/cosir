"""后台工作的结论消息：后台终端命令（派生 Session 的结论走 Agent 消息汇报）。"""

from typing import ClassVar, Literal

from openai.types.chat import ChatCompletionUserMessageParam

from app.core.workflow.message_queue.message_bodies.base import (
    EnqueuedMessageBody,
    SessionMessageKind,
    WakeScope,
)
from app.core.workflow.message_queue.message_bodies.rendering import (
    MESSAGE_TAGS,
    escape_tags,
    render_time,
    tag,
)
from app.models.message_context.message_metadata.tool_message_metadata import (
    BackgroundWork,
    ToolMessageMetadata,
    ToolResultFacts,
)
from app.models.message_context.message_metadata.user_message_metadata import UserMessageMetadata


class BackgroundResultBody(EnqueuedMessageBody):
    """后台工作的结论：后台终端命令的结束。

    后台命令对原调用回投一次结论，Session 空闲时开出新 Run（工作属于 Session，登记它的
    Run 可能早已结束）。单项取消的回执（占位终态为 ``cancelled``：被取消的结论只来自单停）是 ``owed``：
    唤醒活动 Run，空闲时只有欠派生方汇报的委派子会话开 Run 收尾（见 ``WakeScope``）；上游收回、删除或
    编辑撤回则放弃工作，不逐项投递；用户停止 Session 不影响它们。重启通知由 system_notice 承载。
    ``tool_name`` 标明来源，``tool_result`` 是模型读到的结论。占位终态表示结论已交付或
    调用被取消；工作本身成功、失败或超时记在结论里。
    ``placeholder_display_data`` 只供结算这次调用的后台占位卡片（终端命令的完整输出等），不渲染给模型；
    没有卡片终态的工作为 ``None``。卡片怎么由结论结算只在 :meth:`settled_placeholder`。
    不投影：结论落在原调用的卡片上，终端状态走 snapshot ``terminal.sessions``。
    ``facts`` 是按模型在这一行实际看到的正文（:meth:`shown_result`）算出的结果事实，并入时原样写到这一行的
    metadata 上（见 ``UserMessageMetadata.facts``）；随队列持久化，所以必须可 JSON 往返。
    """

    KIND: ClassVar[SessionMessageKind] = "background_result"
    TAG: ClassVar[str] = "background_result"
    # 属性已说明是哪次调用的后台结论；可信度由前言的通用规则交代。
    PROMPT_GUIDE: ClassVar[str | None] = None
    PRIORITY: ClassVar[int] = 1
    DEFAULT_PROJECTED: ClassVar[bool] = False
    WAKE: ClassVar[WakeScope] = "new_or_active"
    tool_call_id: str
    tool_name: str
    tool_result: str

    def answered_calls(self) -> frozenset[str]:
        return frozenset({self.tool_call_id})

    placeholder_status: Literal["completed", "cancelled"] = "completed"
    placeholder_cancel_reason: str | None = None
    placeholder_display_data: dict[str, object] | None = None
    facts: ToolResultFacts | None = None
    # 结论产生并回投的时刻，随队列持久化；消费可能晚得多，不能届时重取墙钟。
    ended_at: str

    def settled_placeholder(self, background: BackgroundWork) -> ToolMessageMetadata:
        """这条结论落到原调用卡片上的 metadata（调用方再 ``merged_onto`` 旧值）。并入时（Run 内，经上下文
        工作副本）与没有活动 Run 时（``placeholder_settlement.settle_queued_results``，直接改库）共用：
        结束时间取结论产生的时刻，结算可能晚得多。"""
        return ToolMessageMetadata(
            status=self.placeholder_status,
            display_data=self.placeholder_display_data,
            cancel_reason=self.placeholder_cancel_reason,
            background=background.model_copy(update={"ended_at": self.ended_at}),
        )

    def wake_scope(self) -> WakeScope:
        return "owed" if self.placeholder_status == "cancelled" else "new_or_active"

    @staticmethod
    def shown_result(tool_result: str) -> str:
        """``tool_result`` 在这条消息里给模型看到的样子（防伪造消息标签的转义）。

        正文在标签里独占若干整行（``tag`` 的 ``block``），所以这段文本的每一行就是模型看到的行；按正文算事实的
        生产方（终端输出认已读）必须比对它而不是转义前的原文，两处只经这一个方法，转义规则改了不会分叉。
        """
        return escape_tags(tool_result, MESSAGE_TAGS)

    def render(self) -> tuple[ChatCompletionUserMessageParam, UserMessageMetadata]:
        content = tag(
            self.TAG,
            self.shown_result(self.tool_result),
            {"time": render_time(), "tool_call_id": self.tool_call_id, "tool_name": self.tool_name},
        )
        return (
            ChatCompletionUserMessageParam(role="user", content=content),
            UserMessageMetadata(
                kind="background_result", tool_call_id=self.tool_call_id, facts=self.facts
            ),
        )
