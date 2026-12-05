"""子 Agent 的两类条目：新增或修改、删除。"""

from __future__ import annotations

from app.common.config.configuration import get_tool_registry
from app.core.agents.agent_profile import AgentProfile
from app.models.configuration_proposal import ProposalScope
from app.service.configuration.agents.configuration import AgentConfiguration
from app.service.configuration.proposal.kinds.item_kind import (
    PlannedItem,
    ProposalContext,
    ProposalItemError,
    ProposalItemKind,
)
from app.service.configuration.proposal.payloads.agent import AgentIdPayload, AgentPayload
from app.service.configuration.proposal.targets.agent import AgentTarget


class AgentKind(ProposalItemKind):
    item_type = "agent"
    payload_model = AgentPayload

    def plan(
        self,
        payload: AgentPayload,
        scope: ProposalScope | None,
        context: ProposalContext,
    ) -> PlannedItem:
        target = AgentTarget(context.root_for(self.require_scope(scope)), payload.agent_id)
        current = target.read_state()
        base = (
            AgentConfiguration(**dict(current))  # type: ignore[arg-type]
            if isinstance(current, dict)
            else AgentConfiguration(agent_id=payload.agent_id)
        )
        allowed = (
            base.allowed_tools
            if payload.allowed_tool_groups is None
            else get_tool_registry().tool_groups_to_tool_names(payload.allowed_tool_groups)
        )
        document = AgentConfiguration(
            agent_id=payload.agent_id,
            role=payload.role,
            description=payload.description,
            system_prompt=payload.system_prompt,
            allowed_tools=list(allowed),
            max_steps=payload.max_steps or base.max_steps or AgentProfile.max_steps,
            model_config_id=payload.model_config_id
            if payload.model_config_id is not None
            else base.model_config_id,
            model_settings=base.model_settings,
        )
        return PlannedItem(
            target,
            document.to_json_document(),
            "add" if current is None else "modify",
            payload.agent_id,
        )


class AgentDeleteKind(ProposalItemKind):
    item_type = "agent_delete"
    payload_model = AgentIdPayload

    def plan(
        self,
        payload: AgentIdPayload,
        scope: ProposalScope | None,
        context: ProposalContext,
    ) -> PlannedItem:
        target = AgentTarget(context.root_for(self.require_scope(scope)), payload.agent_id)
        if target.read_state() is None:
            raise ProposalItemError(f"这个作用域没有子 Agent {payload.agent_id}")
        return PlannedItem(target, None, "delete", payload.agent_id)
