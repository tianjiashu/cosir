"""search_content 的每行：命中 ``path:N→原文``、上下文 ``path-N→原文``，→ 之后照抄即原文。"""

from pathlib import Path

from app.core.tool.schemas import ToolExecutionContext
from app.tools.tool_handler.file.search_content import SearchContentTool


def test_match_and_context_lines_keep_the_text_after_the_arrow_verbatim(tmp_path: Path) -> None:
    (tmp_path / "m.py").write_text("def f():\n    return needle\n", encoding="utf-8")
    context = ToolExecutionContext(
        step_id="s", session_id=1, workspace_id=1, workspace_root=tmp_path, run_id=1, turn=1
    )

    found = SearchContentTool().execute(
        pattern="needle", path=".", context=1, execution_context=context
    )

    assert "m.py-1→def f():" in found.content
    assert "m.py:2→    return needle" in found.content
