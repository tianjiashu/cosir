"""整份替换的文档：全局 / 工作区 AGENTS.md、主 Agent 提示词、工作区 ``.fileignore``。"""

from __future__ import annotations

from pathlib import Path
from typing import Any, Literal

from pydantic import JsonValue

from app.service.configuration.instructions.global_instruction_service import (
    InstructionConfigurationService,
)
from app.service.configuration.instructions.main_agent_prompt_service import (
    MainAgentPromptConfigurationService,
)
from app.service.configuration.instructions.workspace_instruction_service import (
    WorkspaceInstructionConfigurationService,
)
from app.service.configuration.proposal.targets.configuration_target import (
    ConfigurationTarget,
    State,
)
from app.service.configuration.workspace_fileignore_configuration_service import (
    WorkspaceFileIgnoreConfigurationService,
)

DocumentName = Literal[
    "global_instructions", "workspace_instructions", "main_agent_prompt", "fileignore"
]
DOCUMENT_LABELS: dict[DocumentName, str] = {
    "global_instructions": "全局 AGENTS.md",
    "workspace_instructions": "工作区 AGENTS.md",
    "main_agent_prompt": "主 Agent 提示词",
    "fileignore": "工作区 .fileignore",
}


class DocumentTarget(ConfigurationTarget):
    """整份替换的文档；写入以读到的 revision 为前置条件，外部恰好在这之间改过时由 service 拒绝。"""

    def __init__(self, document: DocumentName, workspace_root: Path) -> None:
        self.document = document
        self.workspace_root = workspace_root
        self.service: Any
        if document == "global_instructions":
            self.service = InstructionConfigurationService()
        elif document == "main_agent_prompt":
            self.service = MainAgentPromptConfigurationService()
        elif document == "workspace_instructions":
            self.service = WorkspaceInstructionConfigurationService(workspace_root)
        else:
            self.service = WorkspaceFileIgnoreConfigurationService(workspace_root)

    @property
    def descriptor(self) -> dict[str, JsonValue]:
        return {"target": "document", "root": str(self.workspace_root), "name": self.document}

    @property
    def lock_path(self) -> Path:
        return Path(self.service.read().path)

    def read_state(self) -> State | None:
        return str(self.service.read().content)

    def write_state(self, state: State | None) -> None:
        self.service.update(str(state or ""), base_revision=self.service.read().revision)
