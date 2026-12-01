"""模型目录里的一项。"""

from __future__ import annotations

from dataclasses import dataclass

from app.models.enums.reasoning_effort import ReasoningEffort


@dataclass(frozen=True, slots=True)
class DiscoveredModel:
    """模型目录里的一项；接口给不出的能力为 ``None``，由用户在配置页声明。"""

    model_name: str
    display_name: str | None = None
    context_window_k: int | None = None
    supports_image: bool | None = None
    effort_levels: tuple[ReasoningEffort, ...] | None = None
