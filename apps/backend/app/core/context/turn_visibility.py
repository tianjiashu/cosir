"""回合的可见输入与回复判定；写入期回合归属和冷重建共用。"""

from openai.types.chat import ChatCompletionMessageParam

from app.common.message_content import content_to_text
from app.models.message_context.message_metadata.base.message_kinds import TURN_INPUT_KINDS
from app.models.message_context.message_metadata.base.message_metadata_base import MessageMetadata
from app.models.message_context.message_metadata.user_message_metadata import UserMessageMetadata


def is_turn_input(
    message: ChatCompletionMessageParam, metadata: MessageMetadata, project: bool
) -> bool:
    """可见的回合输入（用户输入，含主人交代的工作）；隐藏的输入不在前端开回合，也就不算。"""
    return (
        message["role"] == "user"
        and isinstance(metadata, UserMessageMetadata)
        and metadata.kind in TURN_INPUT_KINDS
        and project
    )


def is_reply_inbound(
    message: ChatCompletionMessageParam, metadata: MessageMetadata, project: bool
) -> bool:
    """可见的来信（Agent 消息）：不开回合，是它所在回合回复里的一段。"""
    return (
        message["role"] == "user"
        and isinstance(metadata, UserMessageMetadata)
        and metadata.kind == "agent_message"
        and project
    )


def is_visible_reply(message: ChatCompletionMessageParam) -> bool:
    """有正文或调用的 assistant 行：实时投影只在这时建出回复（见 ``ensure_reply``）。"""
    return message["role"] == "assistant" and bool(
        content_to_text(message.get("content")) or message.get("tool_calls")
    )


def is_visible_turn_content(
    message: ChatCompletionMessageParam, metadata: MessageMetadata, project: bool
) -> bool:
    """回合已有可见内容的唯一口径；实时写入、驱动恢复与冷重建共用，草稿是否入模型上下文与此无关。"""
    return (
        is_turn_input(message, metadata, project)
        or is_reply_inbound(message, metadata, project)
        or (project and is_visible_reply(message))
    )
