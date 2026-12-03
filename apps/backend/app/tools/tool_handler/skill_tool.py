"""Agent Skills 目录发现与按需加载工具。"""

from __future__ import annotations

import json

from app.core.tool.results.tool_error import tool_error
from app.core.tool.results.tool_success import tool_success
from app.core.tool.schemas import (
    TOOL_SKILL,
    ToolDefinition,
    ToolExecutionContext,
    ToolObservation,
)
from app.core.tool.schemas.tool_grouping import TOOL_GROUP_SKILL
from app.core.tool.tool_base import HandlerBase
from app.service.configuration.skills.catalog import SkillCatalog, SkillLoadError
from app.service.configuration.skills.configuration import SkillConfigurationError
from app.tools.display.skill_display import (
    build_skill_content_display_data,
    build_skill_list_display_data,
)
from app.tools.tool_models.skill_args import SkillArgs


class SkillTool(HandlerBase):
    """列出当前工作区可见的 Skill（系统级与 workspace 级合并），并读取其正文或配套文本资源。"""

    name = TOOL_SKILL
    # 对照 Claude Code 的 Skill 工具补了触发规则（任务被覆盖就先加载、按它做）与「只认目录里的名字」；
    # 目录已在系统提示词里，所以不再要求先 list。
    description = (
        "Load an Agent Skill: a packaged set of instructions the user or project set up for a "
        "particular kind of task (a review checklist, a release procedure, a project workflow). "
        "The available skills are listed with their descriptions in your instructions.\n"
        "- When the task at hand is one a listed skill covers, load it before you start, and "
        "follow its instructions in place of your default approach. When the user asks for a "
        "skill by name, load it.\n"
        "- Only names from the list are valid; do not guess. action='list' re-reads the current "
        "list.\n"
        "- A skill you already loaded in this conversation is still above: follow it rather than "
        "loading it again.\n"
        "- Omit resource_path to load SKILL.md; set it to read a file the skill refers to. Skills "
        "are read as text and nothing runs by itself: when a skill tells you to run one of its "
        "scripts, run it with execute_terminal."
    )
    args_model = SkillArgs
    group = TOOL_GROUP_SKILL

    def execute(
        self,
        action: str,
        skill_name: str | None = None,
        resource_path: str | None = None,
        *,
        execution_context: ToolExecutionContext,
    ) -> ToolObservation:
        """发现 Skill 清单，或读取所选 Skill 的说明和目录内配套资源。

        加载 ``SKILL.md`` 时正文前附 Skill 目录的绝对路径（见 ``SkillDocument.for_model``），
        正文里引用的 ``scripts/``、``references/`` 等相对路径才找得到。
        """

        catalog = SkillCatalog.visible_from(execution_context.workspace_root)
        try:
            if action == "list":
                skills = [skill for skill in catalog.list_skills() if skill.offered_to_model]
                payload = [
                    {"name": skill.name, "description": skill.description} for skill in skills
                ]
                return tool_success(
                    self.name,
                    json.dumps(payload, ensure_ascii=False, indent=2),
                    display_data=build_skill_list_display_data(
                        [{**item, "scope": skill.scope.kind} for item, skill in zip(payload, skills, strict=False)]
                    ),
                )
            if skill_name is None:
                return tool_error(
                    self.name,
                    "skill_name is required to load a Skill. "
                    "Use action='list' to see available names, then set skill_name.",
                )
            if resource_path is None:
                document = catalog.load_enabled(skill_name)
                info, content = document.info, document.for_model(
                    execution_context.output_budget_chars
                )
            else:
                info, content = catalog.load_resource(skill_name, resource_path)
        except SkillConfigurationError:
            # 原因是给用户的中文（含文件路径），已记日志；Agent 只需知道修不了、要交给用户。
            return tool_error(
                self.name,
                "cosir's Skill settings file is unreadable or invalid; tell the user to fix it in the "
                "Skill settings.",
            )
        except SkillLoadError as exc:
            return tool_error(self.name, exc.for_model)

        return tool_success(
            self.name,
            content,
            display_data=build_skill_content_display_data(
                skill_name=skill_name,
                resource_path=resource_path or "SKILL.md",
                scope=info.scope.kind,
            ),
        )

    def to_definition(self) -> ToolDefinition:
        """返回可注册的 Skill 工具定义。"""

        return ToolDefinition(
            name=self.name,
            group=self.group,
            description=self.description,
            handler=self.execute,
            args_model=self.args_model,
        )


def build_skill_definition() -> ToolDefinition:
    """构造 Skill 的固定工具定义。"""

    return SkillTool().to_definition()
