"""Skill 配置页分组视图响应。"""

from typing import Literal

from pydantic import BaseModel

from app.api.schemas.response.SkillInfoResponse import SkillInfoResponse


class SkillEntryResponse(SkillInfoResponse):
    """分组里的一个 Skill：``standing`` 是它的处境，只有 ``effective`` 的条目可以启停；被覆盖时 ``shadowed_by`` 是
    生效那份所在目录的身份（``builtin`` 即 cosir 内置，配置页不展示内置，只能从这里知道）。"""

    standing: Literal["effective", "shadowed"]
    shadowed_by: Literal["builtin", "cosir", "shared"] | None


class SkippedSkillResponse(BaseModel):
    """Skill 目录里一个无法加载的子目录。"""

    directory: str
    reason: str


class SkillGroupResponse(BaseModel):
    """一个根目录（作用域 × 身份）；``location`` 是给人看的位置（如 ``~/.agents/skills``、``.cosir/skills``）。"""

    scope: Literal["system", "workspace"]
    kind: Literal["builtin", "cosir", "shared"]
    location: str
    skipped: list[SkippedSkillResponse]
    skills: list[SkillEntryResponse]


class SkillCatalogViewResponse(BaseModel):
    """配置页分组目录；``agent_skills`` / ``agent_tokens`` 是 Agent 实际看到的目录条数与估算 token，
    ``builtin_skills`` 是其中 cosir 内置的条数（配置页不列内置）。"""

    agent_skills: int
    agent_tokens: int
    builtin_skills: int
    groups: list[SkillGroupResponse]
