"""一个 Skill 的启停（只认这个作用域自己的 Skill）。"""

from __future__ import annotations

from pathlib import Path

from pydantic import JsonValue

from app.service.configuration.proposal.targets.configuration_target import (
    ConfigurationTarget,
    State,
)
from app.service.configuration.skills.configuration import SkillConfiguration
from app.service.configuration.skills.configuration_service import SkillConfigurationService


class SkillEnabledTarget(ConfigurationTarget):
    def __init__(self, root: Path | None, name: str) -> None:
        self.service = SkillConfigurationService(workspace_root=root)
        self.name = name

    @property
    def descriptor(self) -> dict[str, JsonValue]:
        return {
            "target": "skill_enabled",
            "root": self._root_text(self.service.scope.workspace_root),
            "name": self.name,
        }

    @property
    def lock_path(self) -> Path:
        return self.service.scope.skills_config_file

    def read_state(self) -> State | None:
        return SkillConfiguration.read(self.service.scope).skill_enabled(self.name)

    def write_state(self, state: State | None) -> None:
        self.service.set_enabled([self.name], bool(state))
