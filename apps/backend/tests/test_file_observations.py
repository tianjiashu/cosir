"""验证文件读取证据与已交付内容及其版本绑定。"""

from pathlib import Path

from app.core.tool.schemas import ToolExecutionContext
from app.tools.file_system.facts.file_facts import FileFacts
from app.tools.tool_handler.file.apply_patch_tool import ApplyPatchTool
from app.tools.tool_handler.file.edit_file import EditFileTool
from app.tools.tool_handler.file.file_edit import patch_apply
from app.tools.tool_handler.file.read_file import ReadFileTool
from app.tools.tool_handler.file.write_file import WriteFileTool
from tests.file_knowledge_support import in_batch, seen, with_read_files
from tests.live_cold_support import LiveColdEnv, tool_call


def _ctx(root: Path, session_id: int = 1) -> ToolExecutionContext:
    return ToolExecutionContext(
        session_id=session_id, workspace_id=1, workspace_root=root, step_id="s", run_id=1, turn=1
    )


def test_new_file_and_confirmed_own_write_need_no_disk_read(tmp_path: Path) -> None:
    context = _ctx(tmp_path)
    tool = WriteFileTool()
    first = tool.execute("a.txt", "first", context)
    assert first.facts and first.status == "success"
    context = in_batch(context, first)
    assert tool.execute("a.txt", "again", context).status == "success"


def test_read_in_same_model_batch_does_not_unlock_edit(tmp_path: Path) -> None:
    (tmp_path / "a.txt").write_text("old\n", encoding="utf-8")
    context = _ctx(tmp_path)
    observed = ReadFileTool().execute("a.txt", context)
    assert observed.facts
    context = in_batch(context, observed)
    edit = EditFileTool()
    refused = edit.execute(context, "a.txt", "old", "new")
    assert refused.status == "error" and "You have not read" in (refused.content or "")
    context = seen(context, observed)
    assert edit.execute(context, "a.txt", "old", "new").status == "success"


def test_entire_file_required_for_overwrite_and_pages_can_be_combined(tmp_path: Path) -> None:
    (tmp_path / "a.txt").write_text("one\ntwo\nthree\n", encoding="utf-8")
    context = _ctx(tmp_path)
    read = ReadFileTool()
    first = read.execute("a.txt", context, limit=1)
    assert first.facts
    context = seen(context, first)
    tool = WriteFileTool()
    assert tool.execute("a.txt", "new", context).display_data is None
    rest = read.execute("a.txt", context, offset=2)
    assert rest.facts
    context = seen(context, rest)
    assert tool.execute("a.txt", "new", context).status == "success"


def test_edit_after_partial_read_still_cannot_overwrite(tmp_path: Path) -> None:
    (tmp_path / "a.txt").write_text("one\ntwo\n", encoding="utf-8")
    context = _ctx(tmp_path)
    first = ReadFileTool().execute("a.txt", context, limit=1)
    assert first.facts
    context = seen(context, first)
    edit = EditFileTool().execute(context, "a.txt", "one", "new")
    assert edit.status == "success" and edit.facts
    context = in_batch(context, edit)
    overwrite = WriteFileTool().execute("a.txt", "replacement", context)
    assert overwrite.display_data is None


def test_a_change_after_reading_requires_a_new_read_and_does_not_share_sessions(
    tmp_path: Path,
) -> None:
    target = tmp_path / "a.txt"
    target.write_text("old\n", encoding="utf-8")
    context = with_read_files(_ctx(tmp_path), "a.txt")
    tool = WriteFileTool()
    unread = tool.execute("a.txt", "other", _ctx(tmp_path, 2))
    assert unread.status == "error" and "You have not read" in (unread.content or "")
    target.write_text("changed by the user\n", encoding="utf-8")
    assert tool.execute("a.txt", "new", context).display_data is None
    assert tool.execute("a.txt", "new", with_read_files(context, "a.txt")).status == "success"


async def test_delivered_read_qualifies_the_next_model_request(
    backend_env, tmp_path, monkeypatch
) -> None:
    target = tmp_path / "input.txt"
    target.write_text("original\n", encoding="utf-8")
    args = {"path": target.name, "content": "replacement"}
    env = LiveColdEnv(
        tmp_path,
        monkeypatch,
        [
            (
                [
                    {
                        "tool_calls": [
                            tool_call("read", "read_file", {"path": target.name}),
                            tool_call("too-early", "write_file", args, index=1),
                        ]
                    }
                ],
                "tool_calls",
            ),
            ([{"tool_calls": [tool_call("retry", "write_file", args)]}], "tool_calls"),
            ([{"content": "done"}], "stop"),
        ],
    )
    try:
        env.send()
        assert (await env.until("completed")).final_output == "done"
        first_results = {
            message["tool_call_id"]: message["content"]
            for message in env.model.requests[1]
            if message["role"] == "tool"
        }
        assert "original" in first_results["read"]
        assert "You have not read" in first_results["too-early"]
        assert target.read_text() == "replacement"
        env.assert_parity()
    finally:
        await env.close()


def test_patch_error_retains_committed_changes(tmp_path, monkeypatch) -> None:
    targets = ("first.txt", "second.txt")
    for name in targets:
        (tmp_path / name).write_text("original\n", encoding="utf-8")
    context = with_read_files(_ctx(tmp_path), *targets)
    write = patch_apply.atomic_write_text

    def fail_second(path, content, **kwargs):
        if path.name == "second.txt":
            raise OSError("second file became unavailable")
        write(path, content, **kwargs)

    monkeypatch.setattr(patch_apply, "atomic_write_text", fail_second)
    patch = "".join(
        f"diff --git a/{name} b/{name}\n--- a/{name}\n+++ b/{name}\n"
        "@@ -1 +1 @@\n-original\n+replacement\n"
        for name in targets
    )
    result = ApplyPatchTool().execute(context, patch)
    assert result.display_data["kind"] == "file-changes"
    [mutation] = FileFacts.of_payload(result.facts.file_facts).mutations
    assert Path(mutation.path).name == "first.txt"
    assert (tmp_path / "second.txt").read_text() == "original\n"
    context = in_batch(context, result)
    assert WriteFileTool().execute("first.txt", "next", context).status == "success"
