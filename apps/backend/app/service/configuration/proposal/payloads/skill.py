"""导入 Skill 条目的内容：来源目录（元数据、文件清单与冲突关系是预览，在 ``ProposalItem.preview``）。"""

from __future__ import annotations

from pydantic import Field

from app.service.configuration.proposal.payloads.item_payload import ItemPayload


class SkillImportPayload(ItemPayload):
    source_path: str = Field(min_length=1)
