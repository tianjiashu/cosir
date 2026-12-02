"""按条目记下的身份（``ConfigurationTarget.descriptor``）重建目标：应用前在锁内重读、判过期。

不放在基类上：重建要认识全部目标类型，基类反过来导入子类会成环。新增目标类型时在这里登记。
"""

from __future__ import annotations

from pathlib import Path

from pydantic import JsonValue

from app.service.configuration.proposal.targets.agent import AgentTarget
from app.service.configuration.proposal.targets.configuration_target import ConfigurationTarget
from app.service.configuration.proposal.targets.document import DocumentTarget
from app.service.configuration.proposal.targets.environment import EnvironmentTarget
from app.service.configuration.proposal.targets.mcp_server import MCPServerTarget
from app.service.configuration.proposal.targets.skill_enabled import SkillEnabledTarget


def target_from_descriptor(descriptor: dict[str, JsonValue]) -> ConfigurationTarget:
    kind = descriptor["target"]
    name = str(descriptor["name"])
    root = None if descriptor["root"] is None else Path(str(descriptor["root"]))
    if kind == "mcp_server":
        return MCPServerTarget(root, name)
    if kind == "agent":
        return AgentTarget(root, name)
    if kind == "document":
        return DocumentTarget(name, root)  # type: ignore[arg-type]
    if kind == "skill_enabled":
        return SkillEnabledTarget(root, name)
    if kind == "environment":
        return EnvironmentTarget(name)
    raise ValueError(f"未知的配置目标：{kind}")
