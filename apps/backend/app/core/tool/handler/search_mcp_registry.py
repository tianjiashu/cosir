"""search_mcp_registry 工具：在官方 MCP Registry 里查服务，给出可以照抄进 ``propose_configuration`` 的安装草稿。

只读、只联网，不依赖本机运行环境，所以在 ``core/tool``。查询与排序见 ``mcp_registry/registry_client``，草稿规则见
``mcp_registry/install_draft``。结果是外部内容（服务方自己写的描述与地址），经 ``ExternalContent`` 交给模型。

块外另起一段说哪些已经在本机配过（对照 ``visible_servers``：系统级加当前工作区）：不说的话模型会把同一个服务
以另一个名字再配一份（配置提议按名字认目标），用户自己写的配置也可能被注册表草稿顶掉。这段是本机事实，不放进
外部内容块。
"""

import json
from pathlib import Path

import httpx

from app.common.config.logging.logger import log
from app.core.tool.handler.mcp_registry.registry_client import (
    MCPRegistryClient,
    MCPRegistryResponseError,
    RegistryServer,
)
from app.core.tool.handler.mcp_registry.search_mcp_registry_args import SearchMCPRegistryArgs
from app.core.tool.results.external_content import ExternalContent
from app.core.tool.results.tool_error import tool_error
from app.core.tool.results.tool_success import tool_success
from app.core.tool.schemas import (
    TOOL_SEARCH_MCP_REGISTRY,
    ToolDefinition,
    ToolExecutionContext,
    ToolObservation,
)
from app.core.tool.schemas.tool_grouping import TOOL_GROUP_CONFIGURATION
from app.core.tool.tool_base import HandlerBase
from app.service.configuration.mcp.configuration import MCPConfigurationError, visible_servers
from app.service.configuration.mcp.configuration_view import MCPServerEntry
from app.common.network_failure import NetworkFailure

_CONFIGURED_ADVICE = (
    "Do not add a second copy of these. available: nothing to do. disabled: propose mcp_server_enabled. "
    "Other statuses: the user finishes it on the MCP settings page (test, sign in or set variables). To change "
    "one, keep its name and scope."
)


class SearchMCPRegistryTool(HandlerBase):
    name = TOOL_SEARCH_MCP_REGISTRY
    description = (
        "Search the official MCP Registry for an MCP server and how to install it. Results come best first; "
        "publisher is verified by the registry (the GitHub account or domain that published it): prefer the "
        "vendor's own server, since anyone can publish. Each install has a config draft for a mcp_server "
        "change in propose_configuration (add scope); values the user gives are ${VAR} references listed in "
        "inputs: secret ones become secret slots, optional ones show what to add."
    )
    args_model = SearchMCPRegistryArgs
    group = TOOL_GROUP_CONFIGURATION

    def __init__(self, client: MCPRegistryClient) -> None:
        self._client = client

    def execute(
        self, query: str, limit: int, execution_context: ToolExecutionContext
    ) -> ToolObservation:
        try:
            servers = self._client.search(query.strip(), limit)
        except httpx.HTTPError as exc:
            log.warning(
                "mcp_registry_search_failed",
                extra={"msg": "MCP 注册表查询失败", "data": {"error": str(exc)}},
            )
            if (network := NetworkFailure.from_exception(exc)) is not None:
                return tool_error(
                    self.name,
                    network.for_model("MCP Registry search"),
                    status_hint=network.status_hint(),
                )
            return tool_error(
                self.name,
                f"The MCP Registry answered with an error ({exc}). Try again later, or search the web instead.",
                status_hint="注册表出错",
            )
        except MCPRegistryResponseError as exc:
            log.warning(
                "mcp_registry_search_failed",
                extra={"msg": "MCP 注册表的响应不是它的 API 形状", "data": {"error": str(exc)}},
            )
            return tool_error(
                self.name,
                f"MCP Registry search failed: {exc}, often a proxy or gateway page. Search the web for the "
                "vendor's MCP docs instead.",
                status_hint="注册表出错",
            )
        if not servers:
            return tool_success(
                self.name,
                f'No MCP server in the registry matches "{query}". It matches server names only: '
                "try the vendor or product name.",
            )
        body = json.dumps([server.to_model() for server in servers], ensure_ascii=False, indent=1)
        external = ExternalContent()
        content = external.close(external.block("registry_results", body, "the MCP Registry"))
        configured = self._configured(servers, execution_context.workspace_root)
        return tool_success(self.name, f"{content}\n\n{configured}" if configured else content)

    @staticmethod
    def _configured(servers: list[RegistryServer], workspace_root: Path) -> str:
        """本机已经配过的那些（同一个远程地址或同一个包，名字与作用域不限）；都没配过时为空。

        本机配置文件坏了不让搜索失败：照常给结果，只说没法对照。
        """

        try:
            entries = MCPServerEntry.for_servers(visible_servers(workspace_root))
        except MCPConfigurationError as exc:
            log.warning(
                "mcp_registry_configured_check_failed",
                extra={
                    "msg": "读不了本机 MCP 配置，搜索结果不标注已配置",
                    "data": {"error": str(exc)},
                },
            )
            return (
                "Could not read the local MCP configuration, so these were not checked against it."
            )
        lines: list[str] = []
        for server in servers:
            for install in server.installs:
                for entry in entries:
                    config = entry.server.config
                    serves = (
                        config.serves_url(install.identifier)
                        if install.kind == "remote"
                        else config.serves_package(install.identifier)
                    )
                    if serves:
                        scope = (
                            "system" if entry.server.scope.workspace_root is None else "workspace"
                        )
                        lines.append(
                            f"- {server.name} via {install.identifier}: configured as {config.name} "
                            f"({scope}, status {entry.status})"
                        )
        if not lines:
            return ""
        unique = list(dict.fromkeys(lines))
        return "Already configured here:\n" + "\n".join(unique) + "\n" + _CONFIGURED_ADVICE

    def to_definition(self) -> ToolDefinition:
        return ToolDefinition(
            name=self.name,
            group=self.group,
            description=self.description,
            handler=self.execute,
            args_model=self.args_model,
            deferred=True,
        )


def build_search_mcp_registry_definition() -> ToolDefinition:
    return SearchMCPRegistryTool(MCPRegistryClient()).to_definition()
