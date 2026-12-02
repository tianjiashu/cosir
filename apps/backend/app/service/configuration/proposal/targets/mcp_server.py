"""一个 MCP 服务的完整定义（系统级或工作区级）；写入后做一次连接测试。"""

from __future__ import annotations

from pathlib import Path

from pydantic import JsonValue

from app.models.configuration_proposal import ItemVerification
from app.service.configuration.mcp.configuration import MCPConfiguration, MCPServerConfig
from app.service.configuration.mcp.configuration_service import MCPConfigurationService
from app.service.configuration.proposal.targets.configuration_target import (
    ConfigurationTarget,
    State,
)


class MCPServerTarget(ConfigurationTarget):
    def __init__(self, root: Path | None, name: str) -> None:
        self.service = MCPConfigurationService(workspace_root=root)
        self.name = name

    @property
    def descriptor(self) -> dict[str, JsonValue]:
        return {
            "target": "mcp_server",
            "root": self._root_text(self.service.scope.workspace_root),
            "name": self.name,
        }

    @property
    def lock_path(self) -> Path:
        return self.service.scope.mcp_servers_file

    def read_state(self) -> State | None:
        for server in MCPConfiguration.read(self.service.scope).servers:
            if server.name == self.name:
                return server.model_dump(mode="json")
        return None

    def write_state(self, state: State | None) -> None:
        if state is None:
            self.service.delete(self.name)
            return
        config = MCPServerConfig.model_validate(state)
        if self.read_state() is None:
            self.service.create(config)
        else:
            self.service.replace(self.name, config)

    async def verify(self, state: State | None) -> tuple[ItemVerification | None, str | None]:
        if state is None:
            return None, None
        config = MCPServerConfig.model_validate(state)
        if not config.enabled:
            return None, None
        result = await self.service.test(config)
        if result.success:
            return "verified", f"已连接 · {len(result.tools)} 个工具"
        if result.needs_sign_in:
            return "needs_login", "需要登录授权"
        return "failed", result.error or "连接失败"
