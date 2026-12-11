"""read_configuration 工具：读本机 cosir 配置（系统级 + 当前工作区），密钥只报有没有。

配置的事实、校验与配置页状态推导都归 ``app.service.configuration``，文件也由它读；这里只复用
``ConfigurationReadView``，不碰本机文件，所以在 ``core/tool``。只读、免审批（对照宿主的 ``get_settings``）。
"""

import json

from app.core.tool.handler.configuration.configuration_args import (
    ConfigurationDomain,
    ReadConfigurationArgs,
)
from app.core.tool.results.tool_success import tool_success
from app.core.tool.schemas import (
    TOOL_READ_CONFIGURATION,
    ToolDefinition,
    ToolExecutionContext,
    ToolObservation,
)
from app.core.tool.schemas.tool_grouping import TOOL_GROUP_CONFIGURATION
from app.core.tool.tool_base import HandlerBase
from app.service.configuration.configuration_read_view import ConfigurationReadView
from app.service.configuration.terminal_sandbox_grants import grants_in_effect
from app.service.depends import get_session_service


class ReadConfigurationTool(HandlerBase):
    name = TOOL_READ_CONFIGURATION
    description = (
        "Read how cosir is configured on this computer: MCP servers (with their status), skills, child "
        "agents, instruction documents, environment settings and model connections, for the system and "
        "this workspace. Secrets are never shown, only whether they are set. Read before you propose a "
        "change with propose_configuration, and to answer questions about the current setup. "
        "The terminal permission mode and terminal sandbox grants are reported read-only: only the user "
        "can change them."
    )
    args_model = ReadConfigurationArgs
    group = TOOL_GROUP_CONFIGURATION

    def execute(
        self,
        domains: list[ConfigurationDomain] | None = None,
        *,
        execution_context: ToolExecutionContext,
    ) -> ToolObservation:
        view = ConfigurationReadView(execution_context.workspace_root).read(
            None if domains is None else list(domains)
        )
        session = get_session_service().get_session(execution_context.session_id)
        # 本机生效的放行（未展开变量，与终端权限通知同一来源）；落实不了放行的平台上为空。
        view["read_only"] = {
            "terminal_permission_mode": session.terminal_permission_mode,
            "terminal_sandbox_grants": grants_in_effect().model_dump(mode="json"),
        }
        return tool_success(self.name, json.dumps(view, ensure_ascii=False, indent=1))

    def to_definition(self) -> ToolDefinition:
        return ToolDefinition(
            name=self.name,
            group=self.group,
            description=self.description,
            handler=self.execute,
            args_model=self.args_model,
            deferred=True,
        )


def build_read_configuration_definition() -> ToolDefinition:
    return ReadConfigurationTool().to_definition()
