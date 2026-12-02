"""环境变量条目的内容：键与新值（名称与原值是预览，在 ``ProposalItem.preview``）。"""

from __future__ import annotations

from pydantic import Field

from app.service.configuration.proposal.payloads.item_payload import ItemPayload


class EnvironmentPayload(ItemPayload):
    key: str = Field(min_length=1)
    after: str
