"""整份替换文档的条目。"""

from __future__ import annotations

from app.models.configuration_proposal import ProposalScope
from app.service.configuration.proposal.kinds.item_kind import (
    PlannedItem,
    ProposalContext,
    ProposalItemKind,
)
from app.service.configuration.proposal.payloads.document import DocumentPayload
from app.service.configuration.proposal.targets.document import DOCUMENT_LABELS, DocumentTarget


class DocumentKind(ProposalItemKind):
    item_type = "document"
    payload_model = DocumentPayload
    scoped = False

    def plan(
        self,
        payload: DocumentPayload,
        scope: ProposalScope | None,
        context: ProposalContext,
    ) -> PlannedItem:
        target = DocumentTarget(payload.document, context.workspace_root)
        return PlannedItem(target, payload.after, "modify", DOCUMENT_LABELS[payload.document])
