"""Skill 的两类条目：启停、导入。"""

from __future__ import annotations

from pathlib import Path

from app.models.configuration_proposal import ProposalScope
from app.service.configuration.extension_scope import ExtensionScope
from app.service.configuration.proposal.kinds.item_kind import (
    PlannedItem,
    ProposalContext,
    ProposalItemError,
    ProposalItemKind,
)
from app.service.configuration.proposal.payloads.item_payload import (
    NamedEnabledPayload,
)
from app.service.configuration.proposal.payloads.skill import SkillImportPayload
from app.service.configuration.proposal.targets.skill_enabled import SkillEnabledTarget
from app.service.configuration.skills.configuration_service import SkillConfigurationService


class SkillEnabledKind(ProposalItemKind):
    item_type = "skill_enabled"
    payload_model = NamedEnabledPayload

    def plan(
        self,
        payload: NamedEnabledPayload,
        scope: ProposalScope | None,
        context: ProposalContext,
    ) -> PlannedItem:
        root = context.root_for(self.require_scope(scope))
        visible = {
            info.name: info for info in SkillConfigurationService(workspace_root=root).list()
        }
        info = visible.get(payload.name)
        if info is None or info.scope.key != ExtensionScope(root).key:
            raise ProposalItemError(f"这个作用域没有自己的 Skill {payload.name}")
        return PlannedItem(
            SkillEnabledTarget(root, payload.name),
            payload.enabled,
            "enable" if payload.enabled else "disable",
            payload.name,
        )


class SkillImportKind(ProposalItemKind):
    """导入是复制一整个目录，没有可整份读写的目标状态：应用时直接调导入器，不比对。"""

    item_type = "skill_import"
    payload_model = SkillImportPayload

    def plan(
        self,
        payload: SkillImportPayload,
        scope: ProposalScope | None,
        context: ProposalContext,
    ) -> PlannedItem:
        self.require_scope(scope)
        if not Path(payload.source_path).is_absolute() or not Path(payload.source_path).is_dir():
            raise ProposalItemError("source_path 必须是存在的 Skill 文件夹的绝对路径")
        return PlannedItem(None, None, "add", Path(payload.source_path).name)
