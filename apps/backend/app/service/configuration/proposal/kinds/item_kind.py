"""配置提议的条目种类：每类条目怎么解释成「哪个目标、要写成什么状态」（``plan``）。

解释在提议时与应用时各做一次（应用时用用户可能改过的内容），内容不成立一律抛 :class:`ProposalItemError`，
消息直接给用户与模型看。这里是基类与解释用的公共事实；每个配置领域的种类在同目录各自的文件里，
按类型取种类见 ``registry``。目标的读写与指纹在 ``targets/``，内容形状在 ``payloads/``。
"""

from __future__ import annotations

from abc import ABC, abstractmethod
from dataclasses import dataclass
from pathlib import Path
from typing import Any, ClassVar

from pydantic import JsonValue, ValidationError

from app.models.configuration_proposal import ProposalAction, ProposalItemType, ProposalScope
from app.service.configuration.proposal.payloads.item_payload import (
    ItemPayload,
)
from app.service.configuration.proposal.targets.configuration_target import (
    ConfigurationTarget,
    State,
)


class ProposalItemError(ValueError):
    """条目内容不成立（提议时或用户改过之后）：消息可直接展示给用户与模型。"""


@dataclass(frozen=True)
class ProposalContext:
    """条目解释所需的会话事实：工作区根（工作区作用域的条目要它）。"""

    workspace_root: Path

    def root_for(self, scope: ProposalScope | None) -> Path | None:
        return self.workspace_root if scope == "workspace" else None


@dataclass(frozen=True)
class PlannedItem:
    """解释好的一项：目标、要写成的状态与展示用的动作 / 名字。"""

    target: ConfigurationTarget | None
    desired: State | None
    action: ProposalAction
    label: str


class ProposalItemKind(ABC):
    """一类条目的解释规则；``plan`` 读当前状态、算出目标状态，内容不成立时抛 :class:`ProposalItemError`。"""

    item_type: ClassVar[ProposalItemType]
    payload_model: ClassVar[type[ItemPayload]]
    scoped: ClassVar[bool] = True

    def parse(self, payload: dict[str, JsonValue]) -> Any:
        try:
            return self.payload_model.model_validate(payload)
        except ValidationError as exc:
            reason = "；".join(
                f"{'.'.join(str(part) for part in error['loc'])}: {error['msg']}"
                for error in exc.errors()
            )
            raise ProposalItemError(f"内容不合法：{reason}") from exc

    @abstractmethod
    def plan(
        self,
        payload: Any,
        scope: ProposalScope | None,
        context: ProposalContext,
    ) -> PlannedItem: ...

    @staticmethod
    def require_scope(scope: ProposalScope | None) -> ProposalScope:
        if scope is None:
            raise ProposalItemError("缺少作用域（system 或 workspace）")
        return scope
