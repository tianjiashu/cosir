"""单次模型响应的观测信息。"""

from app.core.llm_provider.base.model_response import StopKind
from app.core.llm_provider.base.model_usage import ModelUsage
from app.models.message_context.message_metadata.base.message_metadata_base import MessageMetadata


class AssistantMessageMetadata(MessageMetadata):
    """单次模型响应的观测信息，不进入后续模型请求。

    ``stop`` 是归一后的结束原因（分支与展示都看它），``finish_reason`` 保留厂商原值只供排查；
    ``usage`` 是这一次请求的归一用量，``context_window`` 是那次请求所用模型的窗口上限。Session 的上下文占用
    以这两项为唯一事实源（见 ``context_usage_projection``），记在同一行才不会在换模型后错配。
    """

    completion_id: str | None = None
    model: str | None = None
    stop: StopKind | None = None
    finish_reason: str | None = None
    usage: ModelUsage | None = None
    context_window: int | None = None
