"""Agent 预设来源：当前 Agent 的系统预设正文（主 Agent 提示词或子 Agent 定义里的 ``system_prompt``）。

只有一个条目，键为 Agent id：手动分叉后换了 Agent，键随之变化，也算变化。正文由 Agent 注册表从配置
文件生成，本来源不读文件，保留完整原文，超出配置写入预算时告警。
"""

from __future__ import annotations

from collections.abc import Mapping

from app.common.config.constant import Constant
from app.common.text_fingerprint import text_fingerprint
from app.core.context.prompt_sources.cache import projection_cache
from app.core.context.prompt_sources.instruction_budget import warn_instruction_budget
from app.core.context.prompt_sources.source import (
    ItemDiff,
    PromptSource,
    SourceContext,
    SourceItem,
    SourceItems,
    current_text,
)
from app.models.message_context.message_metadata.system_message_metadata import PromptSourceEntry


class AgentPresetSource(PromptSource):
    key = "agent_preset"

    def applies(self, context: SourceContext) -> bool:
        return True

    def project(self, context: SourceContext) -> dict[str, SourceItem]:
        """预设为空时没有条目；超预算时保留全文并记录来源（不记正文）。

        每步都会对账，所以按「Agent + 原文」缓存：原文没变就不重复估算和告警。
        """

        agent = context.agent
        raw = agent.system_prompt
        return projection_cache.get(
            self.key, agent.agent_id, raw, lambda: self._load(agent.agent_id, raw)
        )

    @staticmethod
    def _load(agent_id: str, raw: str | None) -> dict[str, SourceItem]:
        if raw is None or not raw.strip():
            return {}
        warn_instruction_budget(
            raw, source=f"agent:{agent_id}", max_tokens=Constant.SystemPrompt.AGENT_PERSONA_MAX_TOKENS
        )
        return {agent_id: SourceItem(text_fingerprint(raw), raw)}

    def render(self, items: SourceItems) -> str:
        return "\n".join(item.text for item in items.values())

    def describe(
        self, diff: ItemDiff, items: SourceItems, previous: Mapping[str, PromptSourceEntry]
    ) -> str:
        if not items:
            return (
                "- Your agent preset (<agent_layer>) was removed; follow only the remaining layers."
            )
        return "- Your agent preset (<agent_layer>) changed. " + current_text(
            next(iter(items.values())).text
        )
