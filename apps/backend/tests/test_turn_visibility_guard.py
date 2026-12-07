"""回合可见性状态的写入必须经过唯一规则，避免恢复与实时写入各自维护判定。"""

import ast
from pathlib import Path


def visibility_writes_without_rule(source: str) -> list[int]:
    violations = []
    for node in ast.walk(ast.parse(source)):
        if not isinstance(node, ast.Assign | ast.AnnAssign | ast.AugAssign):
            continue
        targets = node.targets if isinstance(node, ast.Assign) else [node.target]
        if not any(isinstance(t, ast.Attribute) and t.attr == "_run_shown" for t in targets):
            continue
        value = node.value
        if isinstance(value, ast.Constant) and value.value is False:
            continue  # 初始化或清空，不构成另一份可见性规则。
        if value is None or not any(
            isinstance(call, ast.Call)
            and isinstance(call.func, ast.Name)
            and call.func.id == "is_visible_turn_content"
            for call in ast.walk(value)
        ):
            violations.append(node.lineno)
    return violations


def test_turn_visibility_writes_use_the_shared_rule():
    directory = Path(__file__).parents[1] / "app/core/context"
    violations = [
        f"{path.name}:{line}"
        for path in directory.rglob("*.py")
        for line in visibility_writes_without_rule(path.read_text())
    ]
    assert not violations, f"回合可见性须调用 turn_visibility 的统一规则：{violations}"


def test_guard_catches_independent_visibility_decisions():
    assert visibility_writes_without_rule(
        "self._run_shown = any(is_visible_reply(r.message) for r in rows)\n"
        "self._run_shown |= metadata.kind == 'agent_message'\n"
        "self._run_shown = True\n"
    ) == [1, 2, 3]
    assert visibility_writes_without_rule(
        "self._run_shown = False\n"
        "self._run_shown = any(is_visible_turn_content(r.message, r.metadata, r.project) for r in rows)\n"
        "self._run_shown |= is_visible_turn_content(message, metadata, project)\n"
    ) == []
