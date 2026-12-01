"""流式响应里的一帧。"""

from __future__ import annotations

from dataclasses import dataclass

from app.core.llm_provider.base.model_response import ModelResponse


@dataclass(frozen=True, slots=True)
class ModelStreamFrame:
    """流里的一帧：这一片带来了什么，加上累计响应。推理只给存在性，不给原文。"""

    response: ModelResponse
    text_delta: str = ""
    reasoning: bool = False
    tool_delta: bool = False
