"""配置对账：Agent 看到的配置与当前配置不同时投净差异通知，基准随通知推进。

覆盖：没变化不说；文档发整份当前全文、替换先前那份；改回去不说；只改空白排版不说、改标点照说；不适用的来源不比较；新来源告知一次；
目录只报增删改（含从「不可用」恢复）；Skill 更新提醒重新加载；基准取上下文里最近一条通知（没有就取系统行），
撤回移出通知后回退；工作区指令文件每次驱动定位一次；投影缓存按文件签名重读。对账经
``request_notices`` 的真实接线、替身 rc 与上下文。
"""

from __future__ import annotations

import os
from pathlib import Path
from types import SimpleNamespace
from unittest import mock

import pytest

from app.common.config.constant import Constant
from app.common.file_signature import stat_signature
from app.common.path import system_cosir as paths
from app.common.workspace_instruction import find_workspace_instruction_file
from app.core.agents.define_agents import main_agent
from app.core.context.context_entry import ContextEntry
from app.core.context.prompt_sources.cache import ProjectionCache, workspace_scope
from app.core.context.prompt_sources.registry import DEFERRED_TOOLS, SKILLS
from app.core.context.prompt_sources.source import ItemDiff, SourceItem
from app.core.context.prompt_sources.sources.deferred_tools import UNAVAILABLE_KEY
from app.core.context.runtime_message_context_manager import RuntimeMessageContextManager
from app.core.context.system_prompt_builder import SystemPromptBuilder
from app.core.tool.schemas.tool_names import TOOL_SEARCH
from app.core.workflow.message_queue.message_bodies.notice import NoticeBody, notices_to_context
from app.core.workflow.notices import request_notices
from app.models.message_context.message_metadata.system_message_metadata import (
    PromptSourceBaseline,
    PromptSourceEntry,
    SystemMessageMetadata,
)
from tests.platform_marks import cross_platform


@pytest.fixture(autouse=True)
def redirect_system_cosir(tmp_path: Path):
    """系统级 ``.cosir`` 指向临时目录：全局 AGENTS.md 与 MCP 配置都从这里读。"""
    paths.override(DATA_DIR=tmp_path / "data")
    yield
    paths.reset()


@pytest.fixture
def workspace(tmp_path: Path) -> Path:
    root = tmp_path / "ws"
    root.mkdir()
    return root


_AGENT = main_agent(system_prompt="Main preset.")
_LOCATE_NOW = object()


def _manager(baseline: PromptSourceBaseline) -> RuntimeMessageContextManager:
    """只装配基准要用的字段：基准放在系统行上。"""
    manager = object.__new__(RuntimeMessageContextManager)
    manager._entries = []
    manager.system_entry = ContextEntry(
        {"role": "system", "content": "system"},
        None,
        0,
        metadata=SystemMessageMetadata(prompt_sources=baseline),
        turn=0,
    )
    return manager


def _reconcile(
    context: RuntimeMessageContextManager,
    workspace: Path,
    tool_names: tuple[str, ...] = (),
    instruction: tuple[Path, Path] | None | object = _LOCATE_NOW,
) -> NoticeBody | None:
    """走 ``request_notices`` 的真实对账；``instruction`` 缺省时现定位，模拟「驱动开始时定位一次」。"""
    rc = SimpleNamespace(
        workspace=SimpleNamespace(root_path=str(workspace)),
        session_space=SimpleNamespace(session_tool_names=tool_names, session_deferred_schemas=()),
        agent=_AGENT,
        workspace_instruction=find_workspace_instruction_file(workspace)
        if instruction is _LOCATE_NOW
        else instruction,
    )
    with (
        mock.patch.object(request_notices, "_runtime_context", lambda: rc),
        mock.patch.object(request_notices, "_message_context", lambda: context),
    ):
        return request_notices._configuration_changed()


def configuration_change_notice(
    workspace: Path, baseline: PromptSourceBaseline, tool_names: tuple[str, ...] = ()
) -> NoticeBody | None:
    return _reconcile(_manager(baseline), workspace, tool_names)


def _write_agents_md(workspace: Path, text: str) -> None:
    (workspace / "AGENTS.md").write_text(text, encoding="utf-8")


def _baseline_now(workspace: Path, tool_names: tuple[str, ...] = ()) -> PromptSourceBaseline:
    """对一个「什么都没看到」的基准对账一次，取告知后的基准，作为「Agent 已看到当前配置」。"""
    notice = configuration_change_notice(workspace, {}, tool_names)
    assert notice is not None and notice.prompt_sources is not None
    return notice.prompt_sources


_LONG_RULES = "\n".join(f"rule {index}: keep this" for index in range(40))


def test_no_change_means_no_notice(workspace: Path) -> None:
    _write_agents_md(workspace, "rule v1")
    baseline = _baseline_now(workspace)

    assert configuration_change_notice(workspace, baseline) is None


def test_changed_workspace_rules_are_sent_in_full(workspace: Path, monkeypatch) -> None:
    """文档发整份当前全文、替换先前那份：Agent 不必回到旧版本上自己拼补丁。"""

    monkeypatch.setattr(Constant.SystemPrompt, "WORKSPACE_INSTRUCTION_MAX_FILE_TOKENS", 3)
    _write_agents_md(workspace, _LONG_RULES)
    baseline = _baseline_now(workspace)
    changed = _LONG_RULES.replace("rule 39: keep this", "rule 39: changed")
    _write_agents_md(workspace, changed)

    notice = configuration_change_notice(workspace, baseline)

    assert notice is not None
    assert notice.notice_kind == "configuration_changed"
    assert notice.content.startswith(
        "Configuration changed since you last saw it. Each part below replaces its earlier copy; "
        "everything not listed still applies:"
    )
    assert "workspace AGENTS.md (<workspace_layer>) changed. Full current text:\n" + changed in notice.content
    # 不发补丁：没有删除行，没改的行也在全文里。
    assert "-rule 39: keep this" not in notice.content
    assert "rule 1: keep this" in notice.content
    # 只说变了的来源：语言、预设、全局指令没变，不出现。
    assert "language" not in notice.content
    assert "agent preset" not in notice.content
    # 告知后的基准对上当前配置：下一步不再重复。
    assert notice.prompt_sources is not None
    assert configuration_change_notice(workspace, notice.prompt_sources) is None


def test_switching_to_another_agents_md_names_both_paths(workspace: Path) -> None:
    (workspace / "pkg").mkdir()
    (workspace / "pkg" / "AGENTS.md").write_text(_LONG_RULES, encoding="utf-8")
    baseline = _baseline_now(workspace)
    _write_agents_md(workspace, _LONG_RULES + "\nroot only")

    notice = configuration_change_notice(workspace, baseline)

    assert notice is not None
    assert "now loaded from ./AGENTS.md (was ./pkg/AGENTS.md)" in notice.content
    assert "Full current text:\n" + _LONG_RULES + "\nroot only" in notice.content


def test_changed_and_reverted_says_nothing(workspace: Path) -> None:
    """只比净差异：在两次对账之间改了又改回去，什么都不说。"""

    _write_agents_md(workspace, "rule v1")
    baseline = _baseline_now(workspace)
    _write_agents_md(workspace, "rule version 2")
    _write_agents_md(workspace, "rule v1")

    assert configuration_change_notice(workspace, baseline) is None


def test_whitespace_only_edit_says_nothing_but_punctuation_does(workspace: Path) -> None:
    """编辑器去行尾空格、调空行不该让 Agent 重读整份规则；标点可能改变含义，照说。"""

    _write_agents_md(workspace, "rule one.\n\nrule two.\n")
    baseline = _baseline_now(workspace)

    _write_agents_md(workspace, "rule one.   \n\n\nrule two.\r\n\n")
    assert configuration_change_notice(workspace, baseline) is None

    _write_agents_md(workspace, "rule one,\n\nrule two.\n")
    notice = configuration_change_notice(workspace, baseline)
    assert notice is not None
    assert "Full current text:\n" in notice.content and "rule one," in notice.content


@pytest.mark.parametrize("where", ["workspace", "global"])
def test_leading_blank_lines_are_not_a_change_for_either_agents_md(workspace: Path, where: str) -> None:
    """两份 AGENTS.md 同一口径：工作区那份的来源标题只在渲染时加，不混进指纹，开头加空行也不算变化。"""

    target = workspace / "AGENTS.md" if where == "workspace" else paths.system_instruction_file()
    target.parent.mkdir(parents=True, exist_ok=True)
    target.write_text("rule one\n\nrule two\n", encoding="utf-8")
    baseline = _baseline_now(workspace)

    target.write_text("\n\n\nrule one\n\nrule two\n", encoding="utf-8")

    assert configuration_change_notice(workspace, baseline) is None


def test_change_after_a_silent_whitespace_edit_sends_the_raw_current_text(workspace: Path) -> None:
    """没告知的空白差异不累积：下一次真变化发磁盘上的原文全文（含那次空白修改）。"""

    _write_agents_md(workspace, "rule one\n\nrule two")
    baseline = _baseline_now(workspace)
    _write_agents_md(workspace, "rule one  \n\n\nrule two")
    assert configuration_change_notice(workspace, baseline) is None

    current = "rule one  \n\n\nrule 2"
    _write_agents_md(workspace, current)
    notice = configuration_change_notice(workspace, baseline)

    assert notice is not None
    assert "Full current text:\n" + current in notice.content


def test_removed_workspace_rules_are_announced(workspace: Path) -> None:
    _write_agents_md(workspace, "rule v1")
    baseline = _baseline_now(workspace)
    (workspace / "AGENTS.md").unlink()

    notice = configuration_change_notice(workspace, baseline)

    assert notice is not None
    assert "workspace AGENTS.md (<workspace_layer>) is gone" in notice.content


@cross_platform  # 按磁盘是否区分大小写分支，两支都要在真实平台上跑到
def test_agents_md_location_is_fixed_within_a_drive(workspace: Path) -> None:
    """定位每次驱动做一次：驱动中途新建的 AGENTS.md 等下一次驱动；已定位文件的内容改动下一步就生效。"""

    _write_agents_md(workspace, "rule v1")
    baseline = _baseline_now(workspace)
    manager = _manager(baseline)
    located = find_workspace_instruction_file(workspace)
    (workspace / "AGENTS.md").unlink()
    (workspace / "agents.md").write_text("rule v1", encoding="utf-8")
    # 大小写不敏感的文件系统上两者是同一个文件；只在区分大小写时验证「沿用定位」。
    if not (workspace / "AGENTS.md").exists():
        assert _reconcile(manager, workspace, instruction=located) is not None  # 定位到的文件没了
    _write_agents_md(workspace, "rule version 2")
    notice = _reconcile(manager, workspace, instruction=located)
    assert notice is not None and "rule version 2" in notice.content


def test_sources_outside_the_session_are_not_compared(workspace: Path) -> None:
    """没有 tool_search 的 Session 不比较延迟工具目录：基准里的旧条目也不会被说成「已删除」。"""

    baseline = _baseline_now(workspace)
    stale = {
        **baseline,
        "deferred_tools": {"mcp__old__x": PromptSourceEntry(fingerprint="fp")},
    }

    assert configuration_change_notice(workspace, stale) is None


def test_a_source_missing_from_the_baseline_is_told_once(workspace: Path) -> None:
    """基准里没有的来源（例如后来才登记的）按「之前什么都没看到」比较，把现有内容告知一次。"""

    baseline = _baseline_now(workspace)
    without_language = {key: value for key, value in baseline.items() if key != "reply_language"}

    notice = configuration_change_notice(workspace, without_language)

    assert notice is not None
    assert "language setting changed" in notice.content


def test_deferred_catalog_change_lists_only_what_changed(workspace: Path) -> None:
    baseline = _baseline_now(workspace, (TOOL_SEARCH,))
    announced = {
        **baseline,
        "deferred_tools": {"mcp__old__x": PromptSourceEntry(fingerprint="fp")},
    }

    notice = configuration_change_notice(workspace, announced, (TOOL_SEARCH,))

    assert notice is not None
    assert "no longer available. Do not search for them" in notice.content
    assert "mcp__old__x\n\nThis is ambient context" in notice.content
    assert "now available" not in notice.content


def test_catalog_readable_again_but_empty_says_so() -> None:
    """之前看到「目录不可用」，现在修好了但没有条目：要说清目录现在为空，不能只说「变了」。"""

    previous = {UNAVAILABLE_KEY: PromptSourceEntry(fingerprint="x")}

    deferred = DEFERRED_TOOLS.describe(ItemDiff.between(previous, {}), {}, previous)
    skills = SKILLS.describe(ItemDiff.between(previous, {}), {}, previous)

    assert "readable again; no new deferred tools are available." in deferred
    assert "readable again; no Skills are available." in skills


def test_updated_skill_asks_to_reload_and_shows_its_current_line() -> None:
    """基准只有指纹：改了的 Skill 一律给出当前那一行，并提醒重新加载。"""

    old = PromptSourceEntry(fingerprint="old")
    items = {"review": SourceItem("new", "- review: d2")}

    text = SKILLS.describe(ItemDiff.between({"review": old}, items), items, {"review": old})

    assert "Updated:\n    - review: d2" in text
    assert "load it again" in text


def test_notice_entry_carries_the_baseline_into_context(workspace: Path) -> None:
    """通知合成进 context 时带上基准：下一次对账（以及重启、分叉之后）从上下文里读到它。"""

    _write_agents_md(workspace, "rule v1")
    notice = configuration_change_notice(workspace, {})
    assert notice is not None

    _message, metadata = notices_to_context([notice])

    assert metadata.notices[0].prompt_sources == notice.prompt_sources


def _entry(text: str) -> PromptSourceEntry:
    return PromptSourceEntry(fingerprint=text)


def _notice_entry(baseline: PromptSourceBaseline | None, sequence: int) -> ContextEntry:
    body = NoticeBody(
        content="x",
        notice_kind="configuration_changed" if baseline is not None else "tool_availability",
        prompt_sources=baseline,
        banned_tools=None if baseline is not None else [],
    )
    message, metadata = notices_to_context([body])
    return ContextEntry(message, 1, sequence, metadata=metadata, turn=1)


def test_baseline_falls_back_to_the_system_prompt_then_follows_notices(workspace: Path) -> None:
    system = {"reply_language": {"language": _entry("a")}}
    later = {"reply_language": {"language": _entry("b")}}
    manager = _manager(system)
    manager._entries = [_notice_entry(None, 1)]

    # 上下文里没有配置变化通知：基准是系统提示词生成时的。
    assert manager.prompt_source_baseline == system

    manager._entries.append(_notice_entry(later, 2))
    assert manager.prompt_source_baseline == later


def test_cache_reloads_only_when_the_signature_changes(tmp_path: Path) -> None:
    cache = ProjectionCache()
    target = tmp_path / "AGENTS.md"
    target.write_text("v1", encoding="utf-8")
    loads: list[int] = []

    def load() -> dict[str, SourceItem]:
        loads.append(1)
        return {}

    cache.get("rules", "ws", stat_signature([target]), load)
    cache.get("rules", "ws", stat_signature([target]), load)
    assert len(loads) == 1
    target.write_text("version 2", encoding="utf-8")
    cache.get("rules", "ws", stat_signature([target]), load)
    assert len(loads) == 2


def test_cache_drops_a_deleted_workspace(tmp_path: Path) -> None:
    cache = ProjectionCache()
    loads: list[int] = []
    # 读取方按作用域键取（同生产调用方），删除方给工作区根、由缓存自己归一化。
    scope = workspace_scope(str(tmp_path))
    cache.get("rules", scope, "sig", lambda: loads.append(1) or {})

    cache.drop_scope(str(tmp_path))
    cache.get("rules", scope, "sig", lambda: loads.append(2) or {})

    assert loads == [1, 2]


def test_signature_notices_a_rewrite_that_restores_mtime(tmp_path: Path) -> None:
    """配置被同长改写后恢复了 mtime（如 ``cp -p`` 覆盖）也要重读：签名带 ctime，系统维护、改不回去。"""
    target = tmp_path / "AGENTS.md"
    target.write_text("old rules", encoding="utf-8")
    before = target.stat()
    signature = stat_signature([target])
    target.write_text("new rules", encoding="utf-8")
    os.utime(target, ns=(before.st_atime_ns, before.st_mtime_ns))

    assert stat_signature([target]) != signature


def test_signature_marks_missing_paths(tmp_path: Path) -> None:
    missing = tmp_path / "missing.json"

    assert stat_signature([missing]) == ((str(missing), None, None, None),)


def test_skill_edit_is_seen_without_waiting(tmp_path: Path, workspace: Path, monkeypatch) -> None:
    """手动改了 SKILL.md：下一次对账就看到，不靠失效通知。"""

    monkeypatch.setenv("HOME", str(tmp_path / "home"))
    skill = workspace / ".agents" / "skills" / "review"
    skill.mkdir(parents=True)
    (skill / "SKILL.md").write_text("---\nname: review\ndescription: v1\n---\n", encoding="utf-8")
    baseline = _baseline_now(workspace, ("skill",))

    (skill / "SKILL.md").write_text(
        "---\nname: review\ndescription: version two\n---\n", encoding="utf-8"
    )
    notice = configuration_change_notice(workspace, baseline, ("skill",))

    assert notice is not None
    assert "version two" in notice.content
    assert "load it again" in notice.content


def _sqlite_manager(store, run) -> RuntimeMessageContextManager:
    """同 ``SessionRuntimeSpace.get_context_manager``：有系统行就恢复，没有就生成一次。"""
    session_id = store.session.id
    system_entry = store.context.get_system_prompt(session_id)
    if system_entry is None:
        prompt = SystemPromptBuilder.build(
            _AGENT, store.workspace.root_path, (), paths.session_scratch_dir(session_id)
        )
        system_entry = store.context.create_system_prompt(
            session_id,
            {"role": "system", "content": prompt.text},
            SystemMessageMetadata(prompt_sources=prompt.baseline),
        )
    context = RuntimeMessageContextManager(
        current_session_id=session_id,
        context_store=store.context,
        workspace_id=store.workspace.id,
        system_entry=system_entry,
    )
    context.begin_run(run)
    return context


def test_baseline_round_trips_and_withdrawal_reverts_it(canonical_store) -> None:
    """真实库往返：通知与本批其余通知合成一行写入后，新的上下文管理器读回告知后的基准、不再重复；
    撤回把这一行移出上下文后，基准回退到系统行，下一次对账重新告知。"""

    store = canonical_store
    workspace = Path(store.workspace.root_path)
    _write_agents_md(workspace, _LONG_RULES)
    run = store.runs.create(store.session.id, status="running")

    first = _sqlite_manager(store, run)
    assert _reconcile(first, workspace) is None

    _write_agents_md(workspace, _LONG_RULES + "\nnew rule")
    notice = _reconcile(first, workspace)
    assert notice is not None and notice.content.endswith("\nnew rule")
    other = NoticeBody(content="tools", notice_kind="tool_availability", banned_tools=[])
    message, metadata = notices_to_context([other, notice])
    first.add_message(message, metadata=metadata, project_to_transport=False)
    row_id = max(row.id for row in store.contexts.get(store.session.id))
    assert first.prompt_source_baseline == notice.prompt_sources

    # 重启后（新的管理器从库重建）基准仍是告知后的：不再重复同一条变化。
    assert _reconcile(_sqlite_manager(store, run), workspace) is None

    with store.factory.begin() as db:
        store.contexts.exclude_rows(store.session.id, frozenset({row_id}), db)
    again = _reconcile(_sqlite_manager(store, run), workspace)
    assert again is not None and again.content.endswith("\nnew rule")
