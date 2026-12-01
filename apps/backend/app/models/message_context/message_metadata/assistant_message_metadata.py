"""单次模型响应的观测信息。"""

from app.core.llm_provider.base.model_response import StopKind
from app.core.llm_provider.base.model_usage import ModelUsage
from app.models.message_context.message_metadata.base.message_metadata_base import MessageMetadata


class AssistantMessageMetadata(MessageMetadata):
    """单次模型响应的观测信息，不进入后续模型请求。

    ``stop`` 是归一后的结束原因（分支与展示都看它），``finish_reason`` 保留厂商原值只供排查；
    ``usage`` 是这一次请求的归一用量。
    """

    completion_id: str | None = None
    model: str | None = None
    stop: StopKind | None = None
    finish_reason: str | None = None
    usage: ModelUsage | None = None
