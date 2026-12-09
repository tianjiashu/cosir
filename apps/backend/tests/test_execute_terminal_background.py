"""execute_terminal 的前后台执行：前台结论、后台占位、用户转到后台、停止命令。

命令走真实的 ``LocalExecutionBackend``（经 Terminal Worker 跑 POSIX ``sleep`` / ``echo``），后台回投替换为记录调用，
不写 SQLite。
"""

from __future__ import annotations

import threading
import time
from dataclasses import replace
from pathlib import Path
from typing import Any

import pytest
from pydantic import ValidationError

from app.common.path.system_cosir import session_scratch_dir
from app.core.context.runtime_message_context_manager import RuntimeMessageContextManager
from app.core.tool.schemas import ToolExecutionContext
from app.core.workflow.cancel.stop_cause import StopCause
from app.core.workflow.message_queue.message_bodies.background_result import BackgroundResultBody
from app.models.message_context.message_metadata.system_message_metadata import (
    SystemMessageMetadata,
)
from app.models.message_context.message_metadata.tool_message_metadata import (
    ToolMessageMetadata,
    ToolResultFacts,
)
from app.models.message_context.message_metadata.user_message_metadata import UserMessageMetadata
from app.tools.file_system.facts.file_facts import FileFacts
from app.tools.file_system.facts.file_version import FileVersion
from app.tools.file_system.write_attribution import write_attribution
from app.tools.terminal_runtime.command.command_output import CommandOutput as _CommandOutput
from app.tools.terminal_runtime.command.local_backend import LocalExecutionBackend
from app.tools.terminal_runtime.permissions.execution_policy import TerminalExecutionPolicy
from app.tools.tool_handler.file.edit_file import EditFileTool
from app.tools.tool_handler.file.write_file import WriteFileTool
from app.tools.tool_handler.terminal.command_conclusion import CommandConclusion
from app.tools.tool_handler.terminal.command_results import command_results
from app.tools.tool_handler.terminal.execute_terminal import ExecuteTerminalTool
from tests.command_job_fakes import patch_enqueue
from tests.file_knowledge_support import in_batch, seen, with_read_files
from tests.live_cold_support import registered
from tests.platform_marks import skip_on
from tests.terminal_test_support import requires_terminal_worker

pytestmark = [
    *skip_on("win32", reason="uses POSIX sleep/echo"),
    requires_terminal_worker,
]

_SESSION_ID = 31


@pytest.fixture
def delivered(monkeypatch: pytest.MonkeyPatch) -> list[tuple[str | None, str, CommandConclusion]]:
    calls: list[tuple[str | None, str, CommandConclusion]] = []

    def deliver(session_id, tool_call_id, conclusion) -> None:
        calls.append((tool_call_id, "execute_terminal", conclusion))

    patch_enqueue(monkeypatch, deliver)
    yield calls
    command_results.drop_session(_SESSION_ID)


def _context(tmp_path: Path, tool_call_id: str) -> ToolExecutionContext:
    return ToolExecutionContext(
        step_id="step-1",
        session_id=_SESSION_ID,
        workspace_id=1,
        workspace_root=tmp_path,
        run_id=1, turn=1,
        tool_call_id=tool_call_id,
        read_terminal_mode=lambda: "full_access",
    )


def _wait_for(predicate, timeout: float = 5.0) -> None:
    deadline = time.monotonic() + timeout
    while not predicate():
        assert time.monotonic() < deadline, "condition not met in time"
        time.sleep(0.02)


def test_foreground_command_returns_its_result_without_registering(tmp_path, delivered) -> None:
    observation = ExecuteTerminalTool().execute(
        command="echo hello", execution_context=_context(tmp_path, "call-fg")
    )
    assert observation.status == "success" and not observation.background
    assert observation.content.startswith("[exit_code=0]") and "hello" in observation.content
    assert not registered(command_results, _SESSION_ID, "call-fg")
    assert delivered == []


def test_background_command_returns_a_placeholder_then_delivers(tmp_path, delivered) -> None:
    observation = ExecuteTerminalTool().execute(
        command="sleep 0.2; echo done",
        intent="test",
        background=True,
        execution_context=_context(tmp_path, "call-bg"),
    )
    # Agent 主动选后台：先做别的，不挂起。
    assert observation.background and not observation.suspend
    assert observation.background.label == "test"
    assert observation.background.ended_at is None
    assert observation.display_data == {
        "kind": "terminal-result",
        "command": "sleep 0.2; echo done",
        "workdir": str(tmp_path.resolve()),
    }
    _wait_for(lambda: len(delivered) == 1)
    tool_call_id, tool_name, payload = delivered[0]
    assert (tool_call_id, tool_name) == ("call-bg", "execute_terminal")
    assert payload.end == "exited" and payload.content.startswith("[exit_code=0]")
    assert "done" in payload.content
    # 占位卡片的终态展示随结论走：完整输出与退出码，不经模型的输出预算。
    card = payload.display_data
    assert card is not None
    assert card["kind"] == "terminal-result" and card["exit_code"] == 0
    assert card["command"] == "sleep 0.2; echo done" and "done" in card["output"]


def test_background_label_falls_back_to_first_command_line_without_intent(
    tmp_path, delivered
) -> None:
    """模型漏写 intent 时命令照常进后台，看板标签退回命令首个非空行。"""
    context = _context(tmp_path, "call-bg-no-intent")
    observation = ExecuteTerminalTool().execute(
        command="\n  sleep 0.1; echo done  \necho more", background=True, execution_context=context
    )
    assert observation.background.label == "sleep 0.1; echo done"
    _wait_for(lambda: len(delivered) == 1)


def test_detached_foreground_command_keeps_running_without_suspending(tmp_path, delivered) -> None:
    """前台没有时限：只有用户转走才离开前台，转走后照样回投结论、不挂起 Agent。"""
    import threading

    box: dict[str, Any] = {}
    thread = threading.Thread(
        target=lambda: box.setdefault(
            "observation",
            ExecuteTerminalTool().execute(
                command="sleep 0.5; echo late",
                execution_context=_context(tmp_path, "call-detach"),
            ),
        )
    )
    thread.start()
    _wait_for(lambda: registered(command_results, _SESSION_ID, "call-detach"))
    assert command_results.detach(_SESSION_ID, "call-detach") == "detached"
    thread.join(2)
    observation = box["observation"]
    assert observation.background and not observation.suspend
    assert "<background_result>" in observation.content
    _wait_for(lambda: len(delivered) == 1)
    assert "late" in delivered[0][2].content


def test_cancelling_a_background_command_kills_its_process_tree(tmp_path, delivered) -> None:
    marker = tmp_path / "finished"
    ExecuteTerminalTool().execute(
        command=f"sleep 2; touch {marker}",
        background=True,
        execution_context=_context(tmp_path, "call-cancel"),
    )
    assert "call-cancel" in command_results.live_background(_SESSION_ID)
    command_results.withdraw_calls(_SESSION_ID, ["call-cancel"])
    assert command_results.live_background(_SESSION_ID) == {}
    time.sleep(2.5)
    # 进程树被杀：命令没有跑完；撤销后的结论被登记表丢弃，不回投。
    assert not marker.exists()
    assert delivered == []


def test_background_payload_fits_the_tools_own_budget(tmp_path, delivered) -> None:
    """后台结论通道没有执行器的通用预算：正文由工具裁一次，标记指向命令自己的全文文件。"""
    from app.common.config.constant import Constant

    # 同批调用多时的最小份额：结论回投时仍按命令启动时的这一份裁。
    budget = Constant.Tools.MIN_OUTPUT_CHARS
    ExecuteTerminalTool().execute(
        command="seq 1 2000",
        background=True,
        execution_context=replace(_context(tmp_path, "call-big"), output_budget_chars=budget),
    )
    _wait_for(lambda: len(delivered) == 1)
    output = delivered[0][2].content
    [log] = list((session_scratch_dir(_SESSION_ID) / "tool-outputs").iterdir())
    assert len(output) <= budget and "2000" in output
    assert output.count("[output truncated:") == 1
    assert str(log) in output


def test_local_backend_kills_the_command_when_stopped(tmp_path) -> None:
    marker = tmp_path / "finished"
    backend = LocalExecutionBackend()
    threading.Timer(0.2, backend.stop).start()
    started = time.monotonic()
    output = _CommandOutput(session_id=1, model_budget_chars=20_000)
    result = backend.execute(
        f"sleep 2; touch {marker}",
        str(tmp_path),
        30,
        output,
        policy=TerminalExecutionPolicy(full_access=True, network=True),
    )
    assert result.end == "cancelled" and result.exit_code is None
    assert time.monotonic() - started < 1.5
    time.sleep(2)
    assert not marker.exists()


def test_parent_stop_retains_real_output_without_delivery(tmp_path, delivered) -> None:
    """停止先结束进程，最终输出写回原卡；不把取消结论回投模型。"""
    from app.core.workflow.cancel.run_cancellation_registry import (
        cancellation_registry,
    )

    marker = tmp_path / "ready"
    ExecuteTerminalTool().execute(
        command=f"printf '已收集\\n'; touch '{marker}'; sleep 10",
        background=True,
        execution_context=_context(tmp_path, "call-parent-stop"),
    )
    _wait_for(marker.exists)
    cancellation_registry.request_cancel(_SESSION_ID, "user")
    try:
        displays = command_results.recall_session(_SESSION_ID)
    finally:
        cancellation_registry.consume(_SESSION_ID)
    assert "已收集" in displays["call-parent-stop"]["output"]
    assert delivered == []


def test_timeout_retains_real_output(tmp_path) -> None:
    result = ExecuteTerminalTool().execute(
        command="printf 'before-timeout\\n'; sleep 10",
        timeout=0.2,
        execution_context=_context(tmp_path, "call-timeout-output"),
    )
    assert result.status == "error"
    assert result.display_data["end"] == "timed_out" and "exit_code" not in result.display_data
    assert "before-timeout" in result.display_data["output"]


def test_foreground_cancel_retains_real_output(tmp_path) -> None:
    from concurrent.futures import ThreadPoolExecutor

    marker = tmp_path / "ready"
    with ThreadPoolExecutor(max_workers=1) as executor:
        result = executor.submit(
            ExecuteTerminalTool().execute,
            command=f"printf 'before-cancel\\n'; touch '{marker}'; sleep 10",
            execution_context=_context(tmp_path, "call-cancel-output"),
        )
        _wait_for(marker.exists)
        assert command_results.request_cancel(_SESSION_ID, "call-cancel-output", StopCause.USER_STOPPED_CALL)
        observation = result.result(timeout=5)
    assert observation.status == "cancelled"
    assert "before-cancel" in observation.display_data["output"]
    # 模型要知道是用户停的、不要自己重跑：这正是它曾把用户停止读成故障并重跑的地方。
    assert observation.content.startswith("cancelled: the user stopped this call;")
    assert "Do not redo it unless the user asks." in observation.content


def test_changes_made_before_the_command_are_not_blamed_on_it(tmp_path) -> None:
    """用户在命令启动前改了读过的文件：命令结果不说「这条命令改的」、也不登记成本会话写的，
    读后通知才能照实说「by the user or another process」。"""
    target = tmp_path / "file.txt"
    target.write_text("original", encoding="utf-8")
    context = with_read_files(_context(tmp_path, "blame"), "file.txt")
    target.write_text("edited by the user", encoding="utf-8")

    result = ExecuteTerminalTool().execute(command="true", execution_context=context)
    assert result.status == "success"
    assert "changed or removed files you read earlier" not in result.content
    assert write_attribution.writer_of(target.resolve(), FileVersion.of(target)) is None


def test_terminal_output_counts_as_reading_but_writes_only_advance_by_disk(tmp_path) -> None:
    """输出逐字显示了文件当前行就交出读取证据；命令写了什么不交写入事实：改了读过的文件当场提醒并登记
    写入者，之前的读取（含终端读到的）不能再拿来编辑，文件工具仍按磁盘版本判断。"""
    target = tmp_path / "file.txt"
    target.write_text("original", encoding="utf-8")
    context = with_read_files(_context(tmp_path, "terminal-reads"), "file.txt")
    tool = ExecuteTerminalTool()

    read = tool.execute(command="cat file.txt", execution_context=context)
    assert read.status == "success" and read.facts is not None
    assert "changed or removed files you read earlier" not in read.content
    context = seen(context, read)
    write = tool.execute(command="echo changed > file.txt", execution_context=context)
    assert write.status == "success" and write.facts is None
    assert target.read_text() == "changed\n"
    assert "changed or removed files you read earlier" in write.content and "file.txt" in write.content
    writer = write_attribution.writer_of(target.resolve(), FileVersion.of(target))
    assert writer is not None and (writer.session_id, writer.by_command) == (_SESSION_ID, True)

    # 读过的版本已经不是磁盘上的了：文件工具照写前版本检查拒绝，模型要先重读；拒绝里说出是谁改的。
    refused = WriteFileTool().execute("file.txt", "new", context)
    assert refused.display_data is None
    assert "likely by one of your own commands" in refused.content


_SOURCE = "def f():\n    a = 1\n    b = 2\n    return a + b\n\n\nprint(f())\n"


def test_foreground_cat_lets_the_next_step_edit_and_overwrite(tmp_path) -> None:
    """前台 ``cat`` 的结论进入上下文后，下一步 ``edit_file`` / ``write_file`` 照「读过全文」放行。"""
    (tmp_path / "f.py").write_text(_SOURCE, encoding="utf-8")
    context = _context(tmp_path, "cat-fg")
    shown = ExecuteTerminalTool().execute(command="cat f.py", execution_context=context)
    assert shown.status == "success" and shown.facts is not None and not shown.facts.content_truncated

    # 同批里刚交出的读取还没给模型看过，不算。
    assert WriteFileTool().execute("f.py", "x\n", in_batch(context, shown)).status == "error"

    context = seen(context, shown)
    edited = EditFileTool().execute(context, "f.py", "a = 1", "a = 10")
    assert edited.status == "success", edited.content
    context = seen(context, edited)
    written = WriteFileTool().execute("f.py", "print(1)\n", context)
    assert written.status == "success", written.content
    assert (tmp_path / "f.py").read_text() == "print(1)\n"


def test_grep_output_is_not_a_read(tmp_path) -> None:
    """只显示一两行（``grep``）不够连续、也不是全文：不交读取证据，写入照旧拒绝。"""
    (tmp_path / "f.py").write_text(_SOURCE, encoding="utf-8")
    context = _context(tmp_path, "grep")
    shown = ExecuteTerminalTool().execute(command="grep -n 'b = 2' f.py", execution_context=context)
    assert shown.status == "success" and "b = 2" in shown.content and shown.facts is None
    context = seen(context, shown)
    assert EditFileTool().execute(context, "f.py", "b = 2", "b = 3").status == "error"
    assert WriteFileTool().execute("f.py", "x\n", context).status == "error"


def test_tool_frame_lines_never_count_as_file_content(tmp_path, delivered) -> None:
    """曾经的缺陷：整段正文参与比对，只含结局标记或一个空行的文件，经 ``wc -l`` 这类命令被记成整读。
    只比对命令自己的输出后，前台与后台都不再交证据；``cat VERSION`` 这种完整输出恰好是小文件的仍算读全。"""
    (tmp_path / "marker.txt").write_text("[exit_code=0]\n", encoding="utf-8")
    (tmp_path / "blank.txt").write_text("\n", encoding="utf-8")
    (tmp_path / "VERSION").write_text("1.2.3\n", encoding="utf-8")
    context = _context(tmp_path, "frame")
    tool = ExecuteTerminalTool()

    for name in ("marker.txt", "blank.txt"):
        counted = tool.execute(command=f"wc -l {name}", execution_context=context)
        assert counted.status == "success" and counted.facts is None
        assert WriteFileTool().execute(name, "x\n", seen(context, counted)).status == "error"

    shown = tool.execute(command="cat VERSION", execution_context=context)
    assert _read_paths(shown.facts) == {str((tmp_path / "VERSION").resolve())}
    assert WriteFileTool().execute("VERSION", "1.2.4\n", seen(context, shown)).status == "success"

    tool.execute(command="wc -l blank.txt", background=True, execution_context=_context(tmp_path, "frame-bg"))
    _wait_for(lambda: len(delivered) == 1)
    assert delivered[0][2].to_background_result("frame-bg").facts is None


def test_background_reads_follow_the_escaped_text_the_model_sees(tmp_path, delivered) -> None:
    """后台回投的正文经消息标签转义：含 ``<user_input`` 的行模型看到的不是原文，不算；前台原样显示则算。"""
    (tmp_path / "tags.txt").write_text("one\ntwo\n<user_input>\nthree\nfour\n", encoding="utf-8")
    (tmp_path / "plain.txt").write_text("a\nb\nc\n", encoding="utf-8")
    context = _context(tmp_path, "call-tags")

    foreground = ExecuteTerminalTool().execute(command="cat tags.txt", execution_context=context)
    assert _read_paths(foreground.facts) == {str((tmp_path / "tags.txt").resolve())}

    ExecuteTerminalTool().execute(command="cat tags.txt", background=True, execution_context=context)
    _wait_for(lambda: len(delivered) == 1)
    body = delivered[0][2].to_background_result("call-tags")
    assert "&lt;user_input>" in body.render()[0]["content"]
    # 转义打断后只剩两段各两行：不够连续，也不是全文。
    assert body.facts is None

    context = _context(tmp_path, "call-plain")
    ExecuteTerminalTool().execute(command="cat plain.txt", background=True, execution_context=context)
    _wait_for(lambda: len(delivered) == 2)
    body = delivered[1][2].to_background_result("call-plain")
    assert _read_paths(body.facts) == {str((tmp_path / "plain.txt").resolve())}


def test_background_reads_land_on_the_merged_result_row(tmp_path, delivered, canonical_store) -> None:
    """后台结论的读取证据随消息持久化，并入后挂在 ``background_result`` 行上（不是更早的占位行），
    经 ``visible_result_facts`` 交给下一次调用；从库重建（重启）照样可见，下一步可直接改这个文件。"""
    store = canonical_store
    (tmp_path / "f.py").write_text(_SOURCE, encoding="utf-8")
    context = _context(tmp_path, "call-merge")
    placeholder = ExecuteTerminalTool().execute(
        command="cat f.py", background=True, execution_context=context
    )
    assert placeholder.background and placeholder.facts is None
    _wait_for(lambda: len(delivered) == 1)
    queued = delivered[0][2].to_background_result("call-merge")
    # 队列持久化是 JSON 往返。
    body = BackgroundResultBody.model_validate(queued.model_dump(mode="json"))
    assert body.facts == queued.facts and body.facts is not None

    run = store.runs.create(store.session.id, status="running")
    manager = _manager(store, run)
    manager.add_message(
        {
            "role": "assistant",
            "content": None,
            "tool_calls": [
                {
                    "id": "call-merge",
                    "type": "function",
                    "function": {"name": "execute_terminal", "arguments": "{}"},
                }
            ],
        }
    )
    manager.add_message(
        {"role": "tool", "tool_call_id": "call-merge", "content": placeholder.content},
        metadata=ToolMessageMetadata(status="pending"),
    )
    message, metadata = body.render()
    assert metadata.facts == body.facts
    manager.add_message(message, metadata=metadata, project_to_transport=False)
    assert manager.visible_result_facts() == (body.facts,)

    rebuilt = _manager(store, run).visible_result_facts()
    assert rebuilt == (body.facts,)
    edited = EditFileTool().execute(
        replace(context, visible_facts=rebuilt), "f.py", "a = 1", "a = 10"
    )
    assert edited.status == "success", edited.content


def test_only_background_result_rows_carry_facts() -> None:
    facts = ToolResultFacts(content_truncated=True)
    assert UserMessageMetadata(kind="background_result", tool_call_id="c", facts=facts).facts == facts
    with pytest.raises(ValidationError):
        UserMessageMetadata(kind="decision", tool_call_id="c", facts=facts)


def _read_paths(facts: ToolResultFacts | None) -> set[str]:
    assert facts is not None and facts.file_facts is not None
    return {read.path for read in FileFacts.of_payload(facts.file_facts).reads}


def _manager(store, run) -> RuntimeMessageContextManager:
    """从库重建的上下文工作副本（与重启后 ``begin_run`` 同一条路径）。"""
    entries = store.context.entries_in_context(store.session.id)
    system_entry = entries[0] if entries else store.context.create_system_prompt(
        store.session.id, {"role": "system", "content": "system"}, SystemMessageMetadata(prompt_sources={})
    )
    manager = RuntimeMessageContextManager(
        current_session_id=store.session.id,
        context_store=store.context,
        workspace_id=store.workspace.id,
        system_entry=system_entry,
    )
    manager.begin_run(run)
    return manager
