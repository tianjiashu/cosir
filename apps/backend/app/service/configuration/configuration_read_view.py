"""给 Agent 读的配置视图（``read_configuration``）：全部配置域，密钥一律只报「有没有」。

与配置页接口的分工：那些接口面向渲染进程（可信、要编辑），会原样回显模型 Key、MCP 里直接写的值；Agent 的
上下文随对话落库、随分叉复制，所以密文在这里一处脱敏，规则：

- 模型连接的 Key、受管的密钥字段、``.env`` 里的用户变量：只报是否已设置（用户变量只列名字）；
- MCP 的 env / headers：``${VAR}`` 引用原样给出（Agent 要据此知道该填哪个密钥槽），直接写的值换成 ``<literal>``；
- 文档、子 Agent、Skill 元数据没有密文，原样给出。

服务状态取配置页同一个推导（``MCPServerEntry``），Agent 与用户看到的是同一个结论。
"""

from __future__ import annotations

from pathlib import Path
from typing import Any

from app.common.config.configuration import get_tool_registry
from app.service.configuration.agents.configuration_service import AgentConfigurationService
from app.service.configuration.environment.configuration_service import (
    EnvironmentConfigurationService,
)
from app.service.configuration.instructions.global_instruction_service import (
    InstructionConfigurationService,
)
from app.service.configuration.instructions.main_agent_prompt_service import (
    MainAgentPromptConfigurationService,
)
from app.service.configuration.instructions.workspace_instruction_service import (
    WorkspaceInstructionConfigurationService,
)
from app.service.configuration.mcp.configuration import visible_servers
from app.service.configuration.mcp.configuration_view import MCPServerEntry
from app.service.configuration.variable_references import has_reference
from app.service.configuration.skills.configuration_service import SkillConfigurationService
from app.service.configuration.workspace_fileignore_configuration_service import (
    WorkspaceFileIgnoreConfigurationService,
)
from app.service.model_config.model_config_service import ModelConfigService

_LITERAL = "<literal>"


class ConfigurationReadView:
    """一个工作区看得到的配置（系统级 + 这个工作区），按配置域取。"""

    def __init__(self, workspace_root: Path) -> None:
        self._root = workspace_root

    def read(self, domains: list[str] | None) -> dict[str, Any]:
        readers = {
            "mcp": self._mcp,
            "skills": self._skills,
            "agents": self._agents,
            "documents": self._documents,
            "environment": self._environment,
            "models": self._models,
        }
        return {
            name: reader() for name, reader in readers.items() if domains is None or name in domains
        }

    def _mcp(self) -> list[dict[str, Any]]:
        result = []
        for entry in MCPServerEntry.for_servers(visible_servers(self._root)):
            config = entry.server.config
            result.append(
                {
                    "name": config.name,
                    "scope": "system" if entry.server.scope.workspace_root is None else "workspace",
                    "transport": config.transport,
                    "command": config.command or None,
                    "args": config.args,
                    "env": {key: self._masked(value) for key, value in config.env.items()},
                    "url": config.url or None,
                    "headers": {key: self._masked(value) for key, value in config.headers.items()},
                    "enabled": config.enabled,
                    "status": entry.status,
                    "variables": {item.name: item.source for item in entry.variables},
                }
            )
        return result

    def _skills(self) -> list[dict[str, Any]]:
        return [
            {
                "name": info.name,
                "description": info.description,
                "scope": info.scope.kind,
                "location": info.root.kind,
                "enabled": info.enabled,
                "directory": str(info.directory),
            }
            for info in SkillConfigurationService(workspace_root=self._root).list()
        ]

    def _agents(self) -> list[dict[str, Any]]:
        registry = get_tool_registry()
        result = []
        for scope, root in (("system", None), ("workspace", self._root)):
            for entry in AgentConfigurationService(workspace_root=root).list_entries():
                document = entry.configuration
                result.append(
                    {
                        "agent_id": document.agent_id,
                        "scope": scope,
                        "builtin": entry.builtin,
                        "role": document.role,
                        "description": document.description,
                        "system_prompt": document.system_prompt,
                        "allowed_tool_groups": sorted(
                            registry.tool_names_to_tool_groups(document.allowed_tools)
                        ),
                        "max_steps": document.max_steps,
                        "model_config_id": document.model_config_id,
                    }
                )
        return result

    def _documents(self) -> dict[str, Any]:
        return {
            "global_instructions": InstructionConfigurationService().read().content,
            "workspace_instructions": WorkspaceInstructionConfigurationService(self._root)
            .read()
            .content,
            "main_agent_prompt": MainAgentPromptConfigurationService().read().content,
            "fileignore": WorkspaceFileIgnoreConfigurationService(self._root).read().content,
        }

    def _environment(self) -> dict[str, Any]:
        service = EnvironmentConfigurationService()
        fields = [
            {
                "key": field["name"],
                "label": field["label"],
                "secret": field["secret"],
                **(
                    {"configured": field["masked"]}
                    if field["secret"]
                    else {"value": field["disk_value"]}
                ),
                **(
                    {"options": [option["value"] for option in field["options"]]}
                    if field["options"]
                    else {}
                ),
                **({"minimum": field["minimum"]} if field["minimum"] is not None else {}),
                **({"maximum": field["maximum"]} if field["maximum"] is not None else {}),
            }
            for field in service.read()
        ]
        return {"fields": fields, "secret_variables": service.user_variable_names()}

    def _models(self) -> list[dict[str, Any]]:
        return [
            {
                "connection_id": connection.id,
                "name": connection.name,
                "protocol": connection.protocol,
                "base_url": connection.base_url,
                "api_key": "configured" if connection.api_key else "missing",
                "models": [model.model_dump(mode="json") for model in connection.models],
            }
            for connection in ModelConfigService().read().connections
        ]

    @staticmethod
    def _masked(value: str) -> str:
        """带引用的值（如 ``Bearer ${GITHUB_TOKEN}``）原样给出：密钥在变量里；整段直接写的值可能就是密钥。"""
        return value if has_reference(value) else _LITERAL
