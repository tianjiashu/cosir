"""MCP 服务的三类条目：新增或修改、启停、删除。"""

from __future__ import annotations

from pydantic import ValidationError

from app.models.configuration_proposal import ProposalScope
from app.service.configuration.mcp.configuration import MCPServerConfig
from app.service.configuration.proposal.kinds.item_kind import (
    PlannedItem,
    ProposalContext,
    ProposalItemError,
    ProposalItemKind,
)
from app.service.configuration.proposal.payloads.item_payload import (
    NamedEnabledPayload,
    NamePayload,
)
from app.service.configuration.proposal.payloads.mcp_server import MCPServerItemPayload
from app.service.configuration.proposal.targets.mcp_server import MCPServerTarget


class MCPServerKind(ProposalItemKind):
    item_type = "mcp_server"
    payload_model = MCPServerItemPayload

    def plan(
        self,
        payload: MCPServerItemPayload,
        scope: ProposalScope | None,
        context: ProposalContext,
    ) -> PlannedItem:
        target = MCPServerTarget(context.root_for(self.require_scope(scope)), payload.config.name)
        try:
            config = MCPServerConfig.model_validate(payload.config.model_dump())
        except ValidationError as exc:
            raise ProposalItemError(f"MCP 服务配置不合法：{exc.errors()[0]['msg']}") from exc
        current = target.read_state()
        return PlannedItem(
            target,
            config.model_dump(mode="json"),
            "add" if current is None else "modify",
            config.name,
        )


class MCPServerEnabledKind(ProposalItemKind):
    item_type = "mcp_server_enabled"
    payload_model = NamedEnabledPayload

    def plan(
        self,
        payload: NamedEnabledPayload,
        scope: ProposalScope | None,
        context: ProposalContext,
    ) -> PlannedItem:
        target = MCPServerTarget(context.root_for(self.require_scope(scope)), payload.name)
        current = target.read_state()
        if not isinstance(current, dict):
            raise ProposalItemError(f"这个作用域没有 MCP 服务 {payload.name}")
        return PlannedItem(
            target,
            {**current, "enabled": payload.enabled},
            "enable" if payload.enabled else "disable",
            payload.name,
        )


class MCPServerDeleteKind(ProposalItemKind):
    item_type = "mcp_server_delete"
    payload_model = NamePayload

    def plan(
        self,
        payload: NamePayload,
        scope: ProposalScope | None,
        context: ProposalContext,
    ) -> PlannedItem:
        target = MCPServerTarget(context.root_for(self.require_scope(scope)), payload.name)
        if target.read_state() is None:
            raise ProposalItemError(f"这个作用域没有 MCP 服务 {payload.name}")
        return PlannedItem(target, None, "delete", payload.name)
