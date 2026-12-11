"""模型响应的事实：正文增量、收口与整条提交；推理仅以 ModelActivityEvent 表示阶段。"""

from typing import Literal

from pydantic import Field

from app.core.events.workflow_event_envelope import WorkflowEventEnvelope
from app.core.llm_provider.base.model_usage import ModelUsage


class AssistantTextDeltaEvent(WorkflowEventEnvelope):
    """非空正文增量；推理原文只保存在 canonical context。"""

    type: Literal["assistant_text_delta"] = "assistant_text_delta"
    source_sequence: int
    # 这次响应所在的回合：投影按它找到（或建出）这一回合的回复。
    turn: int
    part: Literal["text"] = "text"
    delta: str = Field(min_length=1)


class AssistantPartClosedEvent(WorkflowEventEnvelope):
    """生产者确认当前正文段停止追加；消费者不从停顿推断完成。"""

    type: Literal["assistant_part_closed"] = "assistant_part_closed"
    source_sequence: int
    turn: int
    part: Literal["text"] = "text"


class ModelResponseCommittedEvent(WorkflowEventEnvelope):
    """一条完整响应已纳入模型上下文并落库；每个模型步至多一次。

    不可用、被中断或要续写的响应不进上下文，不发本事件。两个字段取自落库的那一行，投影据此更新
    Session 的上下文占用。
    """

    type: Literal["model_response_committed"] = "model_response_committed"
    usage: ModelUsage | None
    context_window: int | None
