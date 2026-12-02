"""MCP 服务条目的内容：完整服务定义。"""

from __future__ import annotations

from typing import Literal

from pydantic import Field

from app.service.configuration.proposal.payloads.item_payload import ItemPayload


class MCPServerPayload(ItemPayload):
    name: str = Field(min_length=1)
    transport: Literal["stdio", "sse", "streamable_http"]
    command: str = ""
    args: list[str] = Field(default_factory=list)
    env: dict[str, str] = Field(default_factory=dict)
    url: str = ""
    headers: dict[str, str] = Field(default_factory=dict)
    enabled: bool = True


class MCPServerItemPayload(ItemPayload):
    config: MCPServerPayload
