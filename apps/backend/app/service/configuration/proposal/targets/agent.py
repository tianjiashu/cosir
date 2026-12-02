"""一个本地子 Agent 的定义文件（系统级或工作区级）。"""

from __future__ import annotations

from pathlib import Path

from pydantic import JsonValue

from app.service.configuration.agents.configuration import (
    AgentConfiguration,
    AgentConfigurationEntry,
)
from app.service.configuration.agents.configuration_service import AgentConfigurationService
from app.service.configuration.proposal.targets.configuration_target import (
    ConfigurationTarget,
    State,
)


class AgentTarget(ConfigurationTarget):
    def __init__(self, root: Path | None, agent_id: str) -> None:
        self.service = AgentConfigurationService(workspace_root=root)
        self.agent_id = agent_id

    @property
    def descriptor(self) -> dict[str, JsonValue]:
        return {
            "target": "agent",
            "root": self._root_text(self.service.workspace_root),
            "name": self.agent_id,
        }

    @property
    def lock_path(self) -> Path:
        return self.service.directory / f"{self.agent_id}.json"

    def _entry(self) -> AgentConfigurationEntry | None:
        return next(
            (
                entry
                for entry in self.service.list_entries()
                if entry.configuration.agent_id == self.agent_id
            ),
            None,
        )

    def read_state(self) -> State | None:
        entry = self._entry()
        return None if entry is None else entry.configuration.to_json_document()

    def write_state(self, state: State | None) -> None:
        entry = self._entry()
        if state is None:
            if entry is not None:
                self.service.delete(self.agent_id)
            return
        document = AgentConfiguration(**dict(state))  # type: ignore[arg-type]
        if entry is None:
            self.service.create(document)
        else:
            self.service.update(self.agent_id, document, base_revision=entry.revision)
