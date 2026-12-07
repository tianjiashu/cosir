"""指令不能以预算为由静默丢失；尾部变更必须进入模型和来源指纹。"""

import ast
from pathlib import Path

import pytest

from app.common.config.constant import Constant
from app.core.context.prompt_sources.registry import (
    AGENT_PRESET,
    GLOBAL_INSTRUCTIONS,
    WORKSPACE_INSTRUCTIONS,
)
from app.core.context.prompt_sources.view import PromptSourceView


@pytest.mark.parametrize("source", [AGENT_PRESET, GLOBAL_INSTRUCTIONS, WORKSPACE_INSTRUCTIONS])
def test_instruction_tail_survives_loading_and_change_notification(tmp_path, monkeypatch, source):
    for name in (
        "AGENT_PERSONA_MAX_TOKENS",
        "GLOBAL_INSTRUCTION_MAX_FILE_TOKENS",
        "WORKSPACE_INSTRUCTION_MAX_FILE_TOKENS",
    ):
        monkeypatch.setattr(Constant.SystemPrompt, name, 3)
    path = tmp_path / "AGENTS.md"

    def project(text):
        path.write_text(text)
        if source is AGENT_PRESET:
            return source._load("example", text)
        if source is GLOBAL_INSTRUCTIONS:
            return source._load(path)
        return source._load((Path("AGENTS.md"), path))

    before = project("Opening rule.\nFinal mandatory rule A.")
    after = project("Opening rule.\nFinal mandatory rule B.")
    assert "Final mandatory rule A." in source.render(before)
    assert "Final mandatory rule B." in source.render(after)
    key = next(iter(before))
    assert before[key].fingerprint != after[key].fingerprint
    baseline = PromptSourceView({source.key: (source, before)}).baseline()
    current = PromptSourceView({source.key: (source, after)})
    assert "Final mandatory rule B." in current.describe_changes(baseline)
    assert not current.describe_changes(current.baseline())


def test_prompt_sources_do_not_truncate_instruction_text():
    directory = Path(__file__).parents[1] / "app/core/context/prompt_sources"
    violations = [
        f"{path.name}:{node.lineno}"
        for path in directory.rglob("*.py")
        for node in ast.walk(ast.parse(path.read_text()))
        if isinstance(node, ast.Call)
        and isinstance(node.func, ast.Attribute)
        and isinstance(node.func.value, ast.Name)
        and node.func.value.id == "TokenEstimator"
        and node.func.attr == "truncate"
    ]
    assert not violations, f"指令须完整保留，超预算只告警：{violations}"
