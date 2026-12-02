"""execute_terminal 的前后台执行：前台结论、后台占位、用户转到后台、停止命令。

命令走真实的 ``LocalExecutionBackend``（经 Terminal Worker 跑 POSIX ``sleep`` / ``echo``），后台回投替换为记录调用，
不写 SQLite。
"""

from __future__ import annotations

import os
import threading
import time
from pathlib import Path
from typing import Any

import pytest

from app.core.tool.schemas import ToolExecutionContext
from app.core.workflow.cancel.stop_cause import StopCause
from app.tools.file_system.facts.file_version import FileVersion
from app.tools.file_system.write_attribution import write_attribution
from app.tools.terminal_runtime.command.command_output import CommandOutput as _CommandOutput
from app.tools.terminal_runtime.command.local_backend import LocalExecutionBackend
from app.tools.terminal_runtime.permissions.policy import TerminalExecutionPolicy
from app.tools.tool_handler.file.write_file import WriteFileTool
from app.tools.tool_handler.terminal.command_results import CommandResultRegistry, command_results
from app.tools.tool_handler.terminal.execute_terminal import ExecuteTerminalTool
from app.utils.path.system_cosir import session_scratch_dir
from tests.file_knowledge_support import with_read_files
from tests.live_cold_support import registered
from tests.terminal_test_support import requires_terminal_worker

pytestmark = [
    pytest.mark.skipif(os.name != "posix", reason="uses POSIX sleep/echo"),
    requires_terminal_worker,
]

_SESSION_ID = 31


@pytest.fixture
def delivered(monkeypatch: pytest.MonkeyPatch) -> list[tuple[str | None, str, dict[str, Any]]]:
    calls: list[tuple[str | None, str, dict[str, Any]]] = []

    def deliver(session_id, tool_call_id, conclusion) -> bool:
        calls.append(
            (
                tool_call_id,
                "execute_terminal",
                {**conclusion.result, "card": conclusion.display_data},
            )
        )
        return True

    monkeypatch.setattr(CommandResultRegistry, "_enqueue_result", staticmethod(deliver))
    yield calls
    command_results.drop_session(_SESSION_ID)


def _context(tmp_path: Path, tool_call_id: str) -> ToolExecutionContext:
    return ToolExecutionContext(
        step_id="step-1",
        session_id=_SESSION_ID,
        workspace_id=1,
        workspace_root=tmp_path,
        run_id=1,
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
    assert payload["end_reason"] == "exited" and payload["exit_code"] == 0
    assert "done" in str(payload["output"])
    # 占位卡片的终态展示随结论走：完整输出与退出码，不经模型的输出预算。
    card = payload["card"]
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
    assert "late" in str(delivered[0][2]["output"])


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


def test_background_payload_fits_the_tools_own_budget(tmp_path, delivered, monkeypatch) -> None:
    """后台结论通道没有执行器的通用预算：正文由工具裁一次，标记指向命令自己的完整日志。"""
    from app.config.constant import Constant

    # 预算要留出头尾整行：标记里是全文文件的绝对路径（测试的临时目录很长，约两百字符）。
    monkeypatch.setattr(Constant.Tools, "MAX_OUTPUT_CHARS", 1500)
    ExecuteTerminalTool().execute(
        command="seq 1 2000",
        background=True,
        execution_context=_context(tmp_path, "call-big"),
    )
    _wait_for(lambda: len(delivered) == 1)
    output = str(delivered[0][2]["output"])
    [log] = list((session_scratch_dir(_SESSION_ID) / "tool-outputs").iterdir())
    assert len(output) <= 1500 and "2000" in output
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


def test_terminal_is_opaque_to_the_file_system(tmp_path) -> None:
    """终端不建立也不推进已读资格：读写都照常执行，不交文件事实；改了读过的文件当场提醒并登记写入者，
    之后的文件工具仍按磁盘版本判断。"""
    target = tmp_path / "file.txt"
    target.write_text("original", encoding="utf-8")
    context = with_read_files(_context(tmp_path, "opaque"), "file.txt")
    tool = ExecuteTerminalTool()

    read = tool.execute(command="cat file.txt", execution_context=context)
    assert read.status == "success" and read.facts is None
    assert "changed or removed files you read earlier" not in read.content
    write = tool.execute(command="echo changed > file.txt", execution_context=context)
    assert write.status == "success" and write.facts is None
    assert target.read_text() == "changed\n"
    assert "changed or removed files you read earlier" in write.content and "file.txt" in write.content
    writer = write_attribution.writer_of(target.resolve(), FileVersion.of(target))
    assert writer is not None and (writer.session_id, writer.by_command) == (_SESSION_ID, True)

    # 读过的版本已经不是磁盘上的了：文件工具照写前版本检查拒绝，模型要先重读；拒绝里说出是谁改的。
    refused = WriteFileTool().execute("file.txt", "new", context)
    assert refused.display_data == {"status_hint": "文件已变化"}
    assert "likely by one of your own commands" in refused.content
