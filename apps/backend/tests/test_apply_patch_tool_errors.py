import errno
from pathlib import Path
from types import SimpleNamespace

from app.core.tool.schemas import ToolExecutionContext
from app.tools.tool_handler.file.apply_patch_tool import ApplyPatchTool
from app.tools.tool_handler.file.file_edit.patch_apply import PatchApplyError, PatchProblem
from app.tools.tool_handler.file.file_edit.patch_diff import FileDiffResult
from tests.file_knowledge_support import with_workspace_reads


def _context(tmp_path: Path) -> ToolExecutionContext:
    return ToolExecutionContext(step_id="step-1", session_id=1, workspace_id=1, workspace_root=tmp_path, run_id=917, turn=1)


def _valid_patch() -> str:
    return "\n".join(
        (
            "diff --git a/a.txt b/a.txt",
            "--- a/a.txt",
            "+++ b/a.txt",
            "@@ -1 +1 @@",
            "-old",
            "+new",
        )
    )


def test_invalid_diff_reports_tool_specific_guidance(tmp_path: Path) -> None:
    observation = ApplyPatchTool().execute(with_workspace_reads(_context(tmp_path)), patch="not a diff")

    assert observation.status == "error"
    assert "Git unified diff" in observation.content
    # 具体诊断在前半句；建议只说「只发 diff」与不支持的操作改用哪个工具。
    assert "Send only the raw diff" in observation.content
    assert "write_file" in observation.content


def test_success_returns_success_without_repeating_the_patch(monkeypatch, tmp_path: Path) -> None:
    (tmp_path / "a.txt").write_text("new\n", encoding="utf-8")
    monkeypatch.setattr(
        "app.tools.tool_handler.file.apply_patch_tool.prepare_patch",
        lambda _operations, _resolver: ({}, []),
    )
    monkeypatch.setattr(
        "app.tools.tool_handler.file.apply_patch_tool.apply_all_with_diff",
        lambda _operations, _resolver, _targets: [],
    )
    monkeypatch.setattr(
        "app.tools.tool_handler.file.apply_patch_tool.check_source_syntax",
        lambda _path, _content: SimpleNamespace(has_error=False),
    )
    monkeypatch.setattr(
        "app.tools.tool_handler.file.apply_patch_tool.build_file_change_display_data",
        lambda _results, _context: {"kind": "file-changes"},
    )
    observation = ApplyPatchTool().execute(with_workspace_reads(_context(tmp_path)), patch=_valid_patch())

    assert observation.status == "success"
    assert observation.content is None
    assert observation.display_data == {"kind": "file-changes"}


def test_apply_failure_guides_regenerating_the_diff(
    monkeypatch,
    tmp_path: Path,
) -> None:
    monkeypatch.setattr(
        "app.tools.tool_handler.file.apply_patch_tool.prepare_patch",
        lambda _operations, _resolver: ({}, []),
    )

    transient_cause = OSError(errno.EAGAIN, "file is locked")

    def fail_apply(_operations, _resolver, _targets):
        try:
            raise transient_cause
        except OSError as cause:
            raise PatchApplyError("file is locked", applied=[]) from cause

    monkeypatch.setattr(
        "app.tools.tool_handler.file.apply_patch_tool.apply_all_with_diff", fail_apply
    )
    observation = ApplyPatchTool().execute(with_workspace_reads(_context(tmp_path)), patch=_valid_patch())

    assert observation.content.startswith("unified diff apply failed: file is locked. ")
    assert "new unified diff" in observation.content


def test_partial_apply_failure_forbids_replaying_the_diff(monkeypatch, tmp_path: Path) -> None:
    monkeypatch.setattr(
        "app.tools.tool_handler.file.apply_patch_tool.prepare_patch",
        lambda _operations, _resolver: ({}, []),
    )

    def fail_after_partial_apply(_operations, _resolver, _targets):
        try:
            raise OSError(0, "file is locked", None, 32)
        except OSError as cause:
            raise PatchApplyError(
                "file is locked",
                applied=[
                    FileDiffResult(
                        path="a.txt",
                        resolved=tmp_path / "a.txt",
                        status="modified",
                        before="one\n",
                        after="ONE\ntwo\n",
                    )
                ],
            ) from cause

    monkeypatch.setattr(
        "app.tools.tool_handler.file.apply_patch_tool.apply_all_with_diff",
        fail_after_partial_apply,
    )
    observation = ApplyPatchTool().execute(with_workspace_reads(_context(tmp_path)), patch=_valid_patch())

    assert observation.content.startswith("unified diff application stopped after partial changes. ")
    assert "do not replay this diff unchanged" in observation.content
    assert "file is locked" not in observation.content
    # 已写入的那部分改动交给界面：调用行显示「部分已写入」并带上它的增删数。
    assert observation.display_data["kind"] == "file-changes"
    assert observation.display_data["kind"] == "file-changes"
    changes = observation.display_data["changes"]
    assert [(c["workspacePath"], c["insertions"], c["deletions"]) for c in changes] == [("a.txt", 2, 1)]


def test_hunk_validation_failure_does_not_write_any_file(tmp_path: Path) -> None:
    target = tmp_path / "a.txt"
    target.write_text("current\n", encoding="utf-8")
    observation = ApplyPatchTool().execute(with_workspace_reads(_context(tmp_path)), patch=_valid_patch())

    assert observation.status == "error"
    assert "no files were modified" in observation.content
    assert target.read_text(encoding="utf-8") == "current\n"


# 计数不符（2026-09-21 真实故障：hunk 头部少算正文行数）必须给出可行动诊断，
# 使模型能核对「按正文应用」的结果，而不是重复失败到触顶。
# 2026-09-21 契约 B：计数不符改为按正文重算 + 提示——工具不再报错，而是报 success 且**确实写入**，
# 并把「第几个 hunk、头部原文、声明值、实际值」写进模型可见的 content。原「error + 零写入」的期望
# 已过时（会话要求把该用例翻转到新契约）。
def test_hunk_count_mismatch_is_repaired_and_names_the_bad_header(tmp_path: Path) -> None:
    target = tmp_path / "a.txt"
    target.write_text("keep\nold\ntail\n", encoding="utf-8")
    patch = "\n".join(
        (
            "diff --git a/a.txt b/a.txt",
            "--- a/a.txt",
            "+++ b/a.txt",
            "@@ -1,3 +1,6 @@",
            " keep",
            "-old",
            "+new",
            " tail",
        )
    )

    observation = ApplyPatchTool().execute(with_workspace_reads(_context(tmp_path)), patch=patch)

    assert observation.status == "success"
    assert observation.content is not None
    assert observation.content.startswith("success\n")
    assert "note: hunk headers declared counts that did not match the hunk body" in (
        observation.content
    )
    assert "'@@ -1,3 +1,6 @@'" in observation.content
    assert "declared source=3 target=6" in observation.content
    assert "body has source=3 target=3" in observation.content
    # 补丁按正文（ctx+rem+add+ctx = 3/3）应用，文件确实被写入为 'keep\nnew\ntail\n'。
    assert target.read_text(encoding="utf-8") == "keep\nnew\ntail\n"


# 目的：失败在调用行上只是标志（不带展示数据），原因交给模型：格式错与校验失败在正文里说法不同。
def test_apply_patch_failures_report_their_cause(monkeypatch, tmp_path: Path) -> None:
    bad = ApplyPatchTool().execute(with_workspace_reads(_context(tmp_path)), patch="not a diff")
    assert bad.status == "error" and bad.display_data is None
    monkeypatch.setattr(
        "app.tools.tool_handler.file.apply_patch_tool.prepare_patch",
        lambda _operations, _resolver: ({}, [PatchProblem("a.txt: context does not match", in_target=False)]),
    )
    invalid = ApplyPatchTool().execute(with_workspace_reads(_context(tmp_path)), patch=_valid_patch())
    assert invalid.status == "error" and invalid.display_data is None
    assert "context does not match" in invalid.content and bad.content != invalid.content
