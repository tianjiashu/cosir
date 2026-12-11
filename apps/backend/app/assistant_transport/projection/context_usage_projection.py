"""上下文占用的投影：实时（响应提交事件）与冷重建（context 行）共用同一条取值规则。

唯一事实源是 context 里模型响应行的 ``AssistantMessageMetadata``（用量与窗口），快照只是镜像。所以只有
改变「哪条响应还在上下文里」的事才改变占用：提交新响应、撤回、分叉复制；Run 的状态迁移与占用无关。
结构化输出与标题支线的请求不写 context，也就不计入。
"""

from collections.abc import Iterable, Sequence
from operator import attrgetter
from typing import cast

from app.assistant_transport.state.conversation_state_context_usage import (
    ConversationStateContextUsage,
    ConversationStateTokenUsage,
)
from app.assistant_transport.state.conversation_state_mutation import ConversationStateMutation
from app.assistant_transport.state.conversation_state_snapshot import ConversationStateSnapshot
from app.core.events import ModelResponseCommittedEvent
from app.core.llm_provider.base.model_usage import ModelUsage
from app.models.message_context.message_metadata.assistant_message_metadata import (
    AssistantMessageMetadata,
)
from app.models.message_context.session_context import SessionContextRecord


def _measured(
    usage: ModelUsage | None, context_window: int | None
) -> ConversationStateContextUsage | None:
    """一条响应给出的占用；没报告输入量（没给或给 0）时算没测到，由调用方沿用更早的一次。

    个别厂商在流的最后一片把输入记成 0：照单全收会让占用归零。整条跳过而不是只补输入，每一项才都
    属于同一次请求。
    """
    if usage is None or not usage.input_tokens:
        return None
    return ConversationStateContextUsage(
        usage=cast(ConversationStateTokenUsage, usage.model_dump()),
        windowTotal=context_window,
    )


def latest_context_usage(
    rows: Iterable[SessionContextRecord],
) -> ConversationStateContextUsage | None:
    """冷重建：仍在上下文里的最后一条有效响应。

    只看 ``include_in_context``：撤回移出的与中断的响应不占上下文；分叉继承来的、不展示的行照样占。
    """
    for row in sorted(rows, key=attrgetter("sequence"), reverse=True):
        if not row.include_in_context or not isinstance(row.metadata, AssistantMessageMetadata):
            continue
        measured = _measured(row.metadata.usage, row.metadata.context_window)
        if measured is not None:
            return measured
    return None


def plan_model_response_committed(
    event: ModelResponseCommittedEvent, state: ConversationStateSnapshot
) -> Sequence[ConversationStateMutation]:
    """新响应进了上下文：整份换成它的占用，不与旧值逐项合并（每一项都属于同一次请求）。"""
    measured = _measured(event.usage, event.context_window)
    if measured is None:
        return []
    return [ConversationStateMutation("set", ("contextUsage",), measured)]
