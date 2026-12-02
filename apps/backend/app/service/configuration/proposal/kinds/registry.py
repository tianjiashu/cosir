"""条目类型 → 种类的登记表；新增条目类型在这里登记（``ProposalItemType`` 与本表一一对应）。"""

from __future__ import annotations

from app.models.configuration_proposal import ProposalItemType
from app.service.configuration.proposal.kinds.agent import AgentDeleteKind, AgentKind
from app.service.configuration.proposal.kinds.document import DocumentKind
from app.service.configuration.proposal.kinds.environment import EnvironmentKind
from app.service.configuration.proposal.kinds.item_kind import ProposalItemKind
from app.service.configuration.proposal.kinds.mcp_server import (
    MCPServerDeleteKind,
    MCPServerEnabledKind,
    MCPServerKind,
)
from app.service.configuration.proposal.kinds.skill import SkillEnabledKind, SkillImportKind

ITEM_KINDS: dict[ProposalItemType, ProposalItemKind] = {
    kind.item_type: kind
    for kind in (
        MCPServerKind(),
        MCPServerEnabledKind(),
        MCPServerDeleteKind(),
        AgentKind(),
        AgentDeleteKind(),
        DocumentKind(),
        SkillImportKind(),
        SkillEnabledKind(),
        EnvironmentKind(),
    )
}
