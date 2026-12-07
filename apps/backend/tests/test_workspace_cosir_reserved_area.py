"""工作区 ``.cosir`` 保留区：文件工具不能写、只读工具能读，工具超长输出的落盘路径是 POSIX 写法。

图片附件已搬到系统级附件库（见 ``test_attachment_dedup.py``），这里只剩工作区保留区本身的回归。
"""

from __future__ import annotations

from pathlib import Path

from app.core.tool.schemas import ToolExecutionContext, ToolObservation
from app.tools.tool_handler.file.edit_file import EditFileTool
from app.tools.tool_handler.file.find_files import FindFilesTool
from app.tools.tool_handler.file.read_file import ReadFileTool
from app.tools.tool_handler.file.search_content import SearchContentTool
from app.tools.tool_handler.file.write_file import WriteFileTool
from tests.tool_output_support import BudgetAt, truncated_artifact_path


def _ctx(root: Path) -> ToolExecutionContext:
    """构造绑定到给定 workspace 根的执行上下文。"""

    return ToolExecutionContext(step_id="step-1", session_id=1, workspace_id=1, workspace_root=root, run_id=1, turn=1)


def test_write_file_into_cosir_no_disk_change(tmp_path: Path) -> None:
    """write_file 指向 ``.cosir`` 子文件：error 且磁盘不变。"""

    root = tmp_path / "ws"
    (root / ".cosir").mkdir(parents=True)
    obs = WriteFileTool().execute(path=".cosir/new.txt", content="hi", execution_context=_ctx(root))
    assert obs.status == "error"
    assert not (root / ".cosir" / "new.txt").exists()


def test_patch_write_into_cosir_no_disk_change(tmp_path: Path) -> None:
    """edit_file 指向 ``.cosir`` 已有文件：error 且内容不变。"""

    root = tmp_path / "ws"
    target = root / ".cosir" / "a.txt"
    target.parent.mkdir(parents=True)
    target.write_text("hello", encoding="utf-8")
    obs = EditFileTool().execute(
        execution_context=_ctx(root), path=".cosir/a.txt", old_string="hello", new_string="bye"
    )
    assert obs.status == "error"
    assert target.read_text(encoding="utf-8") == "hello"


def test_read_file_reads_cosir(tmp_path: Path) -> None:
    """read_file 读 ``.cosir`` 内文件成功（只读工具仍可读）。"""

    root = tmp_path / "ws"
    target = root / ".cosir" / "a.txt"
    target.parent.mkdir(parents=True)
    target.write_text("secret-content", encoding="utf-8")
    obs = ReadFileTool().execute(path=".cosir/a.txt", execution_context=_ctx(root))
    assert obs.status == "success"


def test_search_content_searches_cosir(tmp_path: Path) -> None:
    """search_content 搜 ``.cosir`` 成功。"""

    root = tmp_path / "ws"
    target = root / ".cosir" / "a.txt"
    target.parent.mkdir(parents=True)
    target.write_text("needle-here", encoding="utf-8")
    obs = SearchContentTool().execute(pattern="needle", path=".cosir", execution_context=_ctx(root))
    assert obs.status == "success"


def test_find_files_searches_cosir(tmp_path: Path) -> None:
    """find_files 在 ``.cosir`` 下查找成功。"""

    root = tmp_path / "ws"
    target = root / ".cosir" / "a.txt"
    target.parent.mkdir(parents=True)
    target.write_text("x", encoding="utf-8")
    obs = FindFilesTool().execute(pattern="*.txt", path=".cosir", execution_context=_ctx(root))
    assert obs.status == "success"


def test_artifact_path_text_matches_os_separator_handling(tmp_path: Path) -> None:
    """artifact 返回路径必须是 POSIX 形式（不含反斜杠），与磁盘布局一致。"""

    root = tmp_path / "ws"
    root.mkdir()
    budget = BudgetAt(300)
    obs = ToolObservation(tool_name="t", status="success", content="x" * 500)
    result = budget.apply(obs, _ctx(root))
    artifact_path = truncated_artifact_path(result.content)
    assert "\\" not in str(artifact_path)
    assert (root / artifact_path).is_file()
