"""文档条目的内容：改写后的全文（提议时的原文与增删行数是预览，在 ``ProposalItem.preview``）。"""

from __future__ import annotations

from app.service.configuration.proposal.payloads.item_payload import ItemPayload
from app.service.configuration.proposal.targets.document import DocumentName


class DocumentPayload(ItemPayload):
    document: DocumentName
    after: str
