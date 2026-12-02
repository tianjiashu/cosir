"""子 Agent 条目的内容：定义与按 id 删除。"""

from __future__ import annotations

from pydantic import Field

from app.service.configuration.proposal.payloads.item_payload import ItemPayload


class AgentPayload(ItemPayload):
    agent_id: str = Field(min_length=1)
    role: str
    description: str
    system_prompt: str
    allowed_tool_groups: list[str] | None = None
    max_steps: int | None = Field(default=None, ge=1)
    model_config_id: str | None = None


class AgentIdPayload(ItemPayload):
    agent_id: str = Field(min_length=1)
