"""环境变量条目：只收白名单里的非密钥字段，密钥只能声明成密钥槽。"""

from __future__ import annotations

from app.models.configuration_proposal import ProposalScope
from app.service.configuration.environment.field_catalog import ENVIRONMENT_FIELDS
from app.service.configuration.proposal.kinds.item_kind import (
    PlannedItem,
    ProposalContext,
    ProposalItemError,
    ProposalItemKind,
)
from app.service.configuration.proposal.payloads.environment import EnvironmentPayload
from app.service.configuration.proposal.targets.environment import EnvironmentTarget


class EnvironmentKind(ProposalItemKind):
    item_type = "environment"
    payload_model = EnvironmentPayload
    scoped = False

    def plan(
        self,
        payload: EnvironmentPayload,
        scope: ProposalScope | None,
        context: ProposalContext,
    ) -> PlannedItem:
        field = ENVIRONMENT_FIELDS.get(payload.key)
        if field is None:
            raise ProposalItemError(f"{payload.key} 不是可配置的环境字段")
        if field.secret:
            raise ProposalItemError(f"{payload.key} 是密钥，只能声明成密钥槽由用户填写")
        target = EnvironmentTarget(payload.key)
        return PlannedItem(target, payload.after, "modify", field.label)
