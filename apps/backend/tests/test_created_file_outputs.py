"""新建即产出：文件工具在工作区里新建的文件记为 ``ToolResultFacts.created_files``，投影为 part 的 ``createdFiles``，
并进会话产出清单；修改已有文件、工作区外（含会话临时目录）不算，也不出交付卡。

数据根按 ``system_cosir.override(DATA_DIR=...)`` 指到临时目录。
"""

from __future__ import annotations

from collections.abc import Iterator
from pathlib import Path
from typing import Any

import pytest

from app.assistant_transport.projection.tool_result import project_tool_result
from app.assistant_transport.state.conversation_state_output import project_session_outputs
from app.common.path import system_cosir as paths
from app.core.tool.schemas import ToolExecutionContext
from app.models.message_context.message_metadata.tool_message_metadata import ToolMessageMetadata
from app.service.session import session_scratch
from app.tools.tool_handler.file.read_file import ReadFileTool
from app.tools.tool_handler.file.write_file import WriteFileTool
from tests.platform_marks import cross_platform

pytestmark = cross_platform


@pytest.fixture
def home(tmp_path: Path) -> Iterator[Path]:
    """数据根 ``<home>``，工作区 ``<home>/proj``，会话 1 的临时目录已建好。"""

    root = tmp_path / "home"
    (root / ".cosir").mkdir(parents=True)
    (root / "proj").mkdir()
    paths.override(DATA_DIR=root)
    try:
        session_scratch.ensure_session_scratch(1)
        yield root
    finally:
        paths.reset()


def _ctx(workspace: Path, seen: tuple[Any, ...] = ()) -> ToolExecutionContext:
    return ToolExecutionContext(
        step_id="step-1",
        session_id=1,
        workspace_id=1,
        workspace_root=workspace,
        run_id=1,
        turn=1,
        visible_facts=seen,
    )


def _write(
    workspace: Path, path: str, content: str = "# 报告\n", *, seen: tuple[Any, ...] = ()
) -> Any:
    observation = WriteFileTool().execute(
        path=path, content=content, execution_context=_ctx(workspace, seen)
    )
    assert observation.status == "success"
    return observation


# 目的：Agent 在工作区里新建的文件自动成为产出；潜在缺陷：用户只能在改动卡里翻到它，侧栏「产出」看不到。
def test_creating_a_file_in_the_workspace_records_it_as_an_output(home: Path) -> None:
    workspace = home / "proj"
    observation = _write(workspace, "docs/report.md")

    created = observation.facts.created_files
    assert created is not None and [item.workspace_path for item in created] == ["docs/report.md"]
    assert created[0].kind == "markdown" and created[0].caption is None
    fields = project_tool_result(ToolMessageMetadata(status="completed", facts=observation.facts))
    assert [item["workspacePath"] for item in fields["createdFiles"]] == ["docs/report.md"]
    # 新建不出交付卡：交付卡只读 part 上的 ``deliverables``。
    assert "deliverables" not in fields


# 目的：修改已有文件与会话临时目录里的新建都不算产出（写文件工具只能写工作区与本会话临时目录）；潜在缺陷：
# 临时脚本、被改的源码挤满产出清单。
@pytest.mark.parametrize("where", ["existing", "scratch"])
def test_only_new_files_inside_the_workspace_count(home: Path, where: str) -> None:
    workspace = home / "proj"
    if where == "existing":
        (workspace / "a.py").write_text("old\n", encoding="utf-8")
        # 整文件覆盖要求先读过全文（写入规则），读到的事实交给写入那次调用。
        read = ReadFileTool().execute(path="a.py", execution_context=_ctx(workspace))
        assert _write(workspace, "a.py", seen=(read.facts,)).facts.created_files is None
        return
    assert (
        _write(workspace, str(paths.session_scratch_dir(1) / "overlap.py")).facts.created_files
        is None
    )


# 目的：工作区是用户主目录时，会话临时目录落在工作区里也不算产出；潜在缺陷：临时文件因为「在工作区内」混进清单。
def test_scratch_inside_the_workspace_still_does_not_count(home: Path) -> None:
    observation = _write(home, str(paths.session_scratch_dir(1) / "probe.py"))
    assert observation.facts.created_files is None


# 目的：产出清单合并交付与新建两个来源，同一文件只出现一次、后出现的为准；潜在缺陷：先新建后交付时清单里有两行，
# 或交付带的说明被新建记录盖掉。
def test_session_outputs_merge_created_files_with_deliverables() -> None:
    def file(key: str, caption: str | None = None) -> dict[str, Any]:
        return {
            "type": "file",
            "key": key,
            "caption": caption,
            "workspacePath": key.lstrip("/"),
            "absolutePath": key,
            "kind": "text",
            "size": 1,
            "width": None,
            "height": None,
        }

    def reply(index: int, parts: list[dict[str, Any]]) -> dict[str, Any]:
        return {"id": f"assistant-turn-{index}", "role": "assistant", "turn": index, "parts": parts}

    def call(call_id: str, **fields: Any) -> dict[str, Any]:
        return {"type": "tool-call", "toolCallId": call_id, **fields}

    messages = [
        reply(1, [call("w1", createdFiles=[file("/w/report.md"), file("/w/data.csv")])]),
        reply(2, [call("p1", deliverables=[file("/w/report.md", "周报")])]),
    ]
    outputs = project_session_outputs(messages)  # type: ignore[arg-type]
    assert [(item["key"], item["caption"]) for item in outputs] == [
        ("/w/report.md", "周报"),
        ("/w/data.csv", None),
    ]
