"""配置工具的参数：读取配置的范围，与配置提议的条目、密钥槽。

提议条目按 ``type`` 分成几种形状（模型直接写字段，不写嵌套的 payload）；工具把它们换成
``ProposalItem.payload``，之后的校验与应用都在 ``service/configuration/proposal`` 里，这里只管形状。
条目是普通联合（导出为 ``anyOf``，不用 discriminator：统一 schema 出口不接受它），靠各形状里唯一的
``type`` 字面量与 ``extra="forbid"`` 区分。
"""

from typing import Annotated, Literal

from pydantic import BaseModel, ConfigDict, Field

from app.core.tool.validation.omittable_argument import OmittableStr

ConfigurationDomain = Literal["mcp", "skills", "agents", "documents", "environment", "models"]
Scope = Literal["system", "workspace"]
_SCOPE = "system: every workspace on this computer; workspace: only this workspace (shared with the repository)."


class ReadConfigurationArgs(BaseModel):
    model_config = ConfigDict(strict=True, extra="forbid")

    domains: list[ConfigurationDomain] | None = Field(
        default=None, description="Which parts to read; null reads all of them."
    )


class _Change(BaseModel):
    model_config = ConfigDict(strict=True, extra="forbid")


class KeyValueArg(BaseModel):
    model_config = ConfigDict(strict=True, extra="forbid")

    key: str = Field(description="Variable or header name.")
    value: str = Field(
        description="Write secrets as a reference such as ${GITHUB_TOKEN}, never the secret itself."
    )


class MCPServerChange(_Change):
    type: Literal["mcp_server"] = Field(
        description="Add an MCP server, or replace the one with this name."
    )
    scope: Scope = Field(description=_SCOPE)
    name: str = Field(description="Server name.")
    transport: Literal["stdio", "sse", "streamable_http"] = Field(
        description="stdio runs a local command."
    )
    command: OmittableStr = Field(
        default=None, description="Executable for stdio, e.g. npx; null for remote."
    )
    args: list[str] = Field(default_factory=list, description="Arguments for the stdio command.")
    env: list[KeyValueArg] = Field(
        default_factory=list, description="Environment for the stdio command."
    )
    url: OmittableStr = Field(
        default=None, description="Endpoint for sse / streamable_http; null for stdio."
    )
    headers: list[KeyValueArg] = Field(
        default_factory=list, description="HTTP headers for a remote server."
    )
    enabled: bool = Field(default=True, description="Whether the agent may use it.")


class MCPServerEnabledChange(_Change):
    type: Literal["mcp_server_enabled"] = Field(
        description="Turn an existing MCP server on or off."
    )
    scope: Scope = Field(description="Scope the server is defined in.")
    name: str = Field(description="Existing server name.")
    enabled: bool = Field(description="true turns it on.")


class MCPServerDeleteChange(_Change):
    type: Literal["mcp_server_delete"] = Field(description="Remove an MCP server.")
    scope: Scope = Field(description="Scope the server is defined in.")
    name: str = Field(description="Existing server name.")


class AgentChange(_Change):
    type: Literal["agent"] = Field(
        description="Create a child agent, or update the one with this id."
    )
    scope: Scope = Field(description=_SCOPE)
    agent_id: str = Field(description="Letters, digits, _ and -.")
    role: str = Field(description="Short role name shown to the user.")
    description: str = Field(description="When the main agent should delegate to it.")
    system_prompt: str = Field(description="Its instructions, focused on one job.")
    allowed_tool_groups: list[str] | None = Field(
        default=None,
        description="Tool group names; null keeps the current groups (a new agent gets none).",
    )
    max_steps: int | None = Field(
        default=None, description="Step limit; null keeps the current one."
    )
    model_config_id: OmittableStr = Field(
        default=None, description="Model id; null keeps the current model."
    )


class AgentDeleteChange(_Change):
    type: Literal["agent_delete"] = Field(description="Remove a child agent.")
    scope: Scope = Field(description="Scope the child agent is defined in.")
    agent_id: str = Field(description="Existing child agent id.")


class DocumentChange(_Change):
    type: Literal["document"] = Field(description="Replace an instruction document.")
    document: Literal[
        "global_instructions", "workspace_instructions", "main_agent_prompt", "fileignore"
    ] = Field(description="global_instructions and workspace_instructions are the AGENTS.md files.")
    content: str = Field(description="The whole new content.")


class SkillImportChange(_Change):
    type: Literal["skill_import"] = Field(description="Import a skill folder.")
    scope: Scope = Field(description=_SCOPE)
    source_path: str = Field(
        description="Absolute path of a folder holding SKILL.md, e.g. one you wrote in your scratch directory."
    )


class SkillEnabledChange(_Change):
    type: Literal["skill_enabled"] = Field(description="Turn an existing skill on or off.")
    scope: Scope = Field(description="Scope the skill belongs to.")
    name: str = Field(description="Existing skill name.")
    enabled: bool = Field(description="true turns it on.")


class EnvironmentChangeArg(_Change):
    type: Literal["environment"] = Field(description="Change a non-secret environment setting.")
    key: str = Field(description="Setting key shown by read_configuration.")
    value: str = Field(description="New value.")


# 按 ``type`` 判别：校验只报选中分支的错误（理由见 ``browser_args.actions``）。
ConfigurationChange = Annotated[
    MCPServerChange
    | MCPServerEnabledChange
    | MCPServerDeleteChange
    | AgentChange
    | AgentDeleteChange
    | DocumentChange
    | SkillImportChange
    | SkillEnabledChange
    | EnvironmentChangeArg,
    Field(discriminator="type"),
]


class SecretSlotArg(BaseModel):
    model_config = ConfigDict(strict=True, extra="forbid")

    id: str = Field(description="Your own short id, e.g. github_token.")
    label: str = Field(description="What the user is asked for, in the user's language.")
    hint: OmittableStr = Field(default=None, description="E.g. the permissions the token needs.")
    help_url: OmittableStr = Field(default=None, description="Where the user can get it.")
    variable: str = Field(
        description="Environment variable the value is stored in; reference it as ${NAME}."
    )


class ProposeConfigurationArgs(BaseModel):
    model_config = ConfigDict(strict=True, extra="forbid")

    title: str = Field(description="Short summary of the proposal in the user's language.")
    changes: list[ConfigurationChange] = Field(
        min_length=1, description="The changes, applied in this order."
    )
    secrets: list[SecretSlotArg] = Field(
        default_factory=list,
        description="Secrets only the user may fill in; you never see their values.",
    )
