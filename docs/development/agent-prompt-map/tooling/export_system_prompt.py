"""用真实的 `SystemPromptBuilder` 导出系统提示词模板（只读导入后端，不改业务代码）。

运行方式同 `export_tools.py`（后端虚拟环境、`apps/backend` 下、`CODING_AGENT_DATA_DIR` 指向临时目录），
由 `drift_check.py` 拉起。和运行期的唯一差别：

- 路径类事实（工作区根、临时目录、可写根、cosir 数据目录）与操作系统名都换成占位符
  `{workspace_root}`、`{os}` 等（导出在哪台机器上跑，模板都一样）；
- 读本机配置的提示词来源（Agent 预设、AGENTS.md、Skill、MCP、子 Agent 与延迟工具目录）不去读配置，整段换成
  `{来源 key}`。哪些来源出现仍按来源自己的 `applies` 判定，所以模板里的取舍与运行期一致。
  回复语言例外：那一行的文案写在代码里、只有语言代码来自配置，所以照常渲染，只把语言代码换成 `{language}`。

导出两个版本：侧栏会话的主 Agent，和委派出的通用子 Agent（会话类型与派生深度按运行期规则过滤工具面）。

用法：python export_system_prompt.py <输出 json>
"""

import json
import sys
from pathlib import Path
from types import SimpleNamespace

from app.common.config import configuration
from app.common.config.settings import Settings
from app.core.agents.agent_profile_registry import AgentProfileRegistry
from app.core.context.prompt_sources.registry import PROMPT_SOURCES
from app.core.context.prompt_sources.view import PromptSourceView
from app.core.context.system_prompt_builder import SystemPromptBuilder
from app.core.tool.multi_agent.session_tool_scope import freeze_tool_surface, tools_for_session
from app.models.session.session_kind import SessionType
from app.storage.store_engines import init_storage
from app.tools.tool_registration import build_tool_registry

# (版本 id, Agent profile, 会话类型, 派生深度, 可写根)。子 Agent 可能被收窄可写范围，所以给它可写根占位。
VARIANTS = [
    ("main", "main_agent", SessionType.USER, 0, None),
    ("delegated", "general-purpose", SessionType.DELEGATED, 1, "{writable_root}"),
]


def _placeholder_machine_facts() -> None:
    """builder 从本机取的两个事实（OS 名、cosir 数据目录）换成占位，模板不随导出机器变。"""
    import app.core.context.system_prompt_builder as builder
    builder.HostPlatform = SimpleNamespace(current=lambda: SimpleNamespace(display_name="{os}"))
    builder.system_cosir_dir = lambda: "{system_cosir_dir}"


# 文案在代码里、只有一个值来自配置的来源：照常渲染（值换成占位），不整段替换
_RENDERED_SOURCES = {"reply_language"}


def _placeholder_sources() -> None:
    """来源只判定是否适用、不读配置，正文换成 `{key}`（_RENDERED_SOURCES 照常渲染）。"""
    Settings.DEFAULT_LANGUAGE = "{language}"

    def collect(cls, ctx):
        return cls({s.key: (s, s.project(ctx) if s.key in _RENDERED_SOURCES else {}) for s in PROMPT_SOURCES if s.applies(ctx)})

    def render(self, source):
        if source.key not in self.projections:
            return ""
        return source.render(self.projections[source.key][1]) if source.key in _RENDERED_SOURCES else "{%s}" % source.key

    PromptSourceView.collect = classmethod(collect)
    PromptSourceView.render = render


def _render(agent_id: str, session_type: SessionType, depth: int, writable_root: str | None) -> str:
    profile = configuration.get_agent_registry().resolve(AgentProfileRegistry.SYSTEM_WORKSPACE, agent_id)
    selected = profile.select_tools(configuration.get_tool_registry().get_all_definitions())
    surface = freeze_tool_surface(tools_for_session(session_type, selected, depth=depth))
    deferred = set(surface.deferred)
    # builder 只取 Agent 的身份与预设，预设已换成占位，所以给它一个只带身份字段的替身
    agent = SimpleNamespace(agent_id=profile.agent_id, agent_type=profile.agent_type, role=profile.role, system_prompt=profile.system_prompt)
    prompt = SystemPromptBuilder.build(
        agent, "{workspace_root}", [s["name"] for s in surface.schemas], writable_root, Path("{scratch_dir}"),
        deferred_tools=[s for s in surface.schemas if s["name"] in deferred],
    )
    return prompt.text


def main(out: Path) -> None:
    init_storage()
    configuration.set_agent_registry(configuration.build_agent_registry())
    configuration.set_tool_registry(build_tool_registry())
    _placeholder_machine_facts()
    _placeholder_sources()
    out.write_text(json.dumps({vid: _render(*rest) for vid, *rest in VARIANTS}, ensure_ascii=False, indent=1))


if __name__ == "__main__":
    main(Path(sys.argv[1]))
