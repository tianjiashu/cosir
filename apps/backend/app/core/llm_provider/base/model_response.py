"""一次模型响应的归一形状，以及它为什么停下。"""

from __future__ import annotations

from dataclasses import dataclass
from typing import Literal

from openai.types.chat import ChatCompletionAssistantMessageParam

from app.core.llm_provider.base.model_usage import ModelUsage

# 一次响应为什么停下，各协议把厂商原值归到这五类；流被截断、没拿到原因时是 ``None``。
#   end          正常说完
#   tool_use     停下来等工具结果
#   truncated    输出没有正常收尾（到了输出上限，或厂商给了不认识的原因）
#   refusal      模型或厂商的安全策略拒绝作答
#   context_full 上下文窗口装不下
StopKind = Literal["end", "tool_use", "truncated", "refusal", "context_full"]


@dataclass(frozen=True, slots=True)
class ModelResponse:
    """一次模型响应的归一形状；流式时是到当前帧为止的累计值。

    ``message`` 每帧都是新对象，持有方可以就地改（context 冻结调用 id 时会改）。``stop_reason`` 是厂商
    原值，只用于日志与观测，分支一律看 ``stop``。
    """

    message: ChatCompletionAssistantMessageParam
    completion_id: str | None = None
    model: str | None = None
    stop: StopKind | None = None
    stop_reason: str | None = None
    # 厂商对结束原因的说明（如拒绝作答的理由），没有时为 None；只用于展示与排查。
    stop_detail: str | None = None
    usage: ModelUsage | None = None
