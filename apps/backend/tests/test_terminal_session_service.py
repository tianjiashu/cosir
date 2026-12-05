"""终端服务契约：按行读取、条件等待（事件驱动）、Agent 填入准入、后台等待与 snapshot 投影。

worker 用假替身按协议喂事件；真实 PTY 行为见 ``test_terminal_shell_integration.py``。Agent 对交互
终端只能「填入一行、不执行」：原有用 ``write`` 整行/按键驱动 shell 的用例改成用户输入
（``runtime.user_input``，与终端 WS 的 raw 帧同一路径）。
"""

from __future__ import annotations

import threading
import time
from pathlib import Path
from typing import Any

import pytest
from terminal_test_support import (
    FakeWorker,
    ReadyWorker,
    active_session_ids,
    geometry,
    make_service,
    never,
    run_in_thread,
    session_entries,
    session_view,
    start,
    user_enter,
    wait_until,
)

from app.common.config.constant import Constant
from app.tools.terminal_runtime.errors import (
    TerminalError,
    TerminalIntegrationRequiredError,
    TerminalPrefillRejectedError,
    TerminalSessionCapacityError,
    TerminalSessionNotFoundError,
    TerminalSessionOwnershipError,
    TerminalSessionStateError,
    TerminalWorkerBackpressureError,
    TerminalWorkerUnavailableError,
)
from app.tools.terminal_runtime.observation.wait import TerminalWait
from app.tools.tool_handler.terminal.command_results import command_results
from tests.platform_marks import cross_platform

pytestmark = cross_platform


@pytest.fixture(autouse=True)
def _drop_entries() -> Any:
    yield
    for session_id in range(1, 10):
        command_results.drop_session(session_id)


def prefill(service: Any, terminal_session_id: str, command: str, *, session_id: int = 1) -> Any:
    return service.require(terminal_session_id, session_id).prefill(
        command, run_id=1, tool_call_id=_call_id(), budget_chars=Constant.Tools.MAX_OUTPUT_CHARS
    )


def read(service: Any, terminal_session_id: str, **kwargs: Any) -> Any:
    return service.require(terminal_session_id, 1).read(
        is_cancelled=never, budget_chars=Constant.Tools.MAX_OUTPUT_CHARS, **kwargs
    )


def _call_id() -> str:
    return f"call-{time.monotonic_ns()}"


def prompt(worker: FakeWorker, cwd: str = "/w") -> None:
    """shell 集成报告「已回到提示符」：这是 Agent 填入的前提。"""
    worker.prompt(cwd=cwd)


# ---------------------------------------------------------------- 生命周期与归属


def test_start_list_close_and_ownership(monkeypatch, tmp_path: Path) -> None:
    service, workers = make_service(monkeypatch)
    terminal_session_id = start(service, tmp_path)
    meta = session_view(service, terminal_session_id)
    assert meta.summary.startswith(f"session {terminal_session_id} · zsh · running")
    with pytest.raises(TerminalSessionOwnershipError):
        service.require(terminal_session_id, 2)
    with pytest.raises(TerminalSessionNotFoundError):
        service.close("missing", session_id=1)
    closed = service.close(terminal_session_id, session_id=1)
    assert closed.status == "closed"
    assert workers[0].closed
    assert active_session_ids(service) == []
    assert session_entries(service, 1)[0]["status"] == "closed"
    assert service.active_session_count() == 0


def test_active_session_capacity_is_global(monkeypatch, tmp_path: Path) -> None:
    monkeypatch.setattr(Constant.Terminal, "MAX_ACTIVE_SESSIONS", 2)
    service, _ = make_service(monkeypatch)
    start(service, tmp_path)
    start(service, tmp_path, session_id=2)
    with pytest.raises(TerminalSessionCapacityError):
        start(service, tmp_path, session_id=3)
    assert service.active_session_count() == 2


def test_worker_exit_cleanup_runs_off_reader_thread_and_notifies(monkeypatch, tmp_path) -> None:
    changes: list[int] = []
    service, workers = make_service(monkeypatch, on_changed=changes.append)
    terminal_session_id = start(service, tmp_path)
    workers[0].exit(3)
    wait_until(lambda: workers[0].closed)
    [entry] = session_entries(service, 1)
    assert entry["status"] == "exited" and entry["exitCode"] == 3
    wait_until(lambda: len(changes) >= 2)
    assert set(changes) == {1}
    assert read(service, terminal_session_id).status == "exited"


def test_worker_disconnect_fails_session_but_not_after_exit(monkeypatch, tmp_path) -> None:
    """读线程补发的 ``disconnected`` 把活会话收敛为 failed；shell 已退出后到达的断开不改写终态。"""
    service, workers = make_service(monkeypatch)
    start(service, tmp_path)
    workers[0].emit({"type": "disconnected"})
    wait_until(lambda: workers[0].closed)
    [entry] = session_entries(service, 1)
    assert (entry["status"], entry["endReason"]) == ("failed", "worker_disconnected")

    exited = start(service, tmp_path)
    workers[1].exit(0)
    workers[1].emit({"type": "disconnected"})
    wait_until(lambda: workers[1].closed)
    entry = next(e for e in session_entries(service, 1) if e["terminalSessionId"] == exited)
    assert (entry["status"], entry["exitCode"]) == ("exited", 0)


def test_worker_unavailable_on_fill_does_not_end_session(monkeypatch, tmp_path) -> None:
    """worker 不可用只作为这次调用的错误抛出，不结束会话；按键按会话已结束回报（不无声丢键）。"""
    service, workers = make_service(monkeypatch, worker_type=ReadyWorker)
    terminal_session_id = start(service, tmp_path)
    prompt(workers[0])

    def unavailable(input: dict[str, Any]) -> None:
        raise TerminalWorkerUnavailableError("terminal worker is not ready")

    workers[0].write = unavailable  # type: ignore[method-assign]
    with pytest.raises(TerminalWorkerUnavailableError):
        prefill(service, terminal_session_id, "ls")
    assert service.require(terminal_session_id, 1).user_input(b"a") == "session_ended"
    assert read(service, terminal_session_id).status == "running"
    assert not workers[0].closed


def test_user_input_after_shell_exit_keeps_exited(monkeypatch, tmp_path) -> None:
    service, workers = make_service(monkeypatch)
    terminal_session_id = start(service, tmp_path)
    workers[0].exit(0)
    wait_until(lambda: workers[0].closed)
    assert service.require(terminal_session_id, 1).user_input(b"a") == "session_ended"
    assert read(service, terminal_session_id).status == "exited"


def test_session_runtimes_orders_active_first_and_keeps_ten_ended(monkeypatch, tmp_path):
    service, _ = make_service(monkeypatch)
    ended = [start(service, tmp_path) for _ in range(12)]
    for terminal_session_id in ended:
        service.close(terminal_session_id, session_id=1)
    live = start(service, tmp_path)
    entries = session_entries(service, 1)
    assert entries[0]["terminalSessionId"] == live
    assert len(entries) == 11
    assert [e["terminalSessionId"] for e in entries[1:]] == ended[2:]
    assert set(entries[0]) == {
        "terminalSessionId", "shellKind", "status", "endReason", "exitCode",
        "integration", "commandRunning", "prefillPending",
        "createdAt",
    }
    assert entries[0]["integration"] == "unavailable"


# ---------------------------------------------------------------- 读取


def test_read_tail_range_and_no_change_notice(monkeypatch, tmp_path: Path) -> None:
    service, workers = make_service(monkeypatch)
    terminal_session_id = start(service, tmp_path)
    workers[0].screen(["$ "], cursor=(0, 2), history=[f"h{i}\n" for i in range(1, 101)])
    result = read(service, terminal_session_id)
    assert result.lines == (62, 101)
    assert "62│h62" in result.text and "lines 62-101 of 1-101 (live from 101)" in result.text
    ranged = read(service, terminal_session_id, start_line=10, limit=3)
    assert ranged.lines == (10, 12) and "10│h10\n11│h11\n12│h12" in ranged.text
    read(service, terminal_session_id, tail=5)
    again = read(service, terminal_session_id, tail=5)
    assert "no change since your last read" in again.text
    # 只读历史区间不计重复。
    read(service, terminal_session_id, start_line=1, limit=2)
    assert "1│h1" in read(service, terminal_session_id, start_line=1, limit=2).text


def test_read_pattern_returns_only_matching_lines_with_continuation(monkeypatch, tmp_path) -> None:
    service, workers = make_service(monkeypatch)
    terminal_session_id = start(service, tmp_path)
    history = [f"{'error' if i % 10 == 0 else 'ok'} {i}\n" for i in range(1, 101)]
    workers[0].screen(["$ "], cursor=(0, 2), history=history)

    found = read(service, terminal_session_id, pattern=r"^error")
    assert found.lines == (10, 100) and not found.screen
    assert "10│error 10\n20│error 20" in found.text and "ok 11" not in found.text
    assert "10 lines match /^error/ in lines 1-101" in found.text

    capped = read(service, terminal_session_id, pattern=r"^error", limit=3)
    assert capped.lines == (10, 30)
    assert "more matches, continue with start_line=40" in capped.text
    resumed = read(service, terminal_session_id, pattern=r"^error", start_line=40, limit=3)
    assert resumed.lines == (40, 60)
    # 同一搜索无变化时只给一行提示。
    assert "no change since your last read" in read(
        service, terminal_session_id, pattern=r"^error", start_line=40, limit=3
    ).text


def test_read_pattern_rejects_tail_and_invalid_regex() -> None:
    from pydantic import ValidationError

    from app.tools.tool_models import TerminalReadArgs

    with pytest.raises(ValidationError, match="tail"):
        TerminalReadArgs.model_validate({"terminal_id": "s", "pattern": "x", "tail": 5})
    with pytest.raises(ValidationError, match="invalid regex"):
        TerminalReadArgs.model_validate({"terminal_id": "s", "pattern": "("})
    # RE2 不回溯，所以不支持环视：模型拿到 RE2 给的原因，改写后重试。
    with pytest.raises(ValidationError, match=r"invalid regex \(RE2 syntax\): invalid perl operator"):
        TerminalReadArgs.model_validate({"terminal_id": "s", "pattern": "(?<=a)b"})


def test_user_typed_lines_are_reported_once(monkeypatch, tmp_path: Path) -> None:
    service, workers = make_service(monkeypatch)
    terminal_session_id = start(service, tmp_path)
    workers[0].screen(["a", "b", "$ "], cursor=(2, 2))
    assert service.require(terminal_session_id, 1).user_input(b"l") == "accepted"
    assert workers[0].writes[-1] == {"type": "raw", "data_base64": "bA=="}
    assert "user typed lines 3-3" in read(service, terminal_session_id).text
    assert "user typed" not in read(service, terminal_session_id, tail=3).text


# ---------------------------------------------------------------- 条件等待


def test_command_returned_without_integration_is_rejected(monkeypatch, tmp_path: Path) -> None:
    service, _ = make_service(monkeypatch)
    terminal_session_id = start(service, tmp_path)
    with pytest.raises(TerminalIntegrationRequiredError):
        read(service, terminal_session_id, wait=TerminalWait(until="command_returned"))


def test_match_wakes_on_event_without_polling(monkeypatch, tmp_path: Path) -> None:
    # 时间片调到 5 秒：若靠轮询，等待不可能在事件到达后立刻结束。
    monkeypatch.setattr(Constant.Terminal, "WAIT_CANCEL_CHECK_SECONDS", 5.0)
    service, workers = make_service(monkeypatch)
    terminal_session_id = start(service, tmp_path)
    wait = TerminalWait(until="match", pattern=r"Listening on \d+", timeout_ms=20000)
    thread, box = run_in_thread(lambda: read(service, terminal_session_id, wait=wait))
    time.sleep(0.1)
    began = time.monotonic()
    workers[0].screen(["$ serve", "Listening on 8080"], cursor=(1, 17))
    thread.join(2)
    assert time.monotonic() - began < 1.0
    assert box["result"].wait_result == {
        "until": "match", "end_reason": "matched", "matched_line": 2
    }


def test_output_quiet_elapsed_and_timeout(monkeypatch, tmp_path: Path) -> None:
    service, _ = make_service(monkeypatch)
    terminal_session_id = start(service, tmp_path)
    began = time.monotonic()
    quiet = read(
        service, terminal_session_id, wait=TerminalWait(until="output_quiet", quiet_ms=200, timeout_ms=3000)
    )
    assert quiet.wait_result["end_reason"] == "output_quiet"
    assert 0.18 < time.monotonic() - began < 1.0
    elapsed = read(service, terminal_session_id, wait=TerminalWait(until="elapsed", timeout_ms=150))
    assert elapsed.wait_result["end_reason"] == "elapsed"
    timeout = read(service, terminal_session_id,
                   wait=TerminalWait(until="match", pattern="never", timeout_ms=150))
    assert timeout.wait_result["end_reason"] == "timeout"


def test_cancel_and_session_end_wake_waits(monkeypatch, tmp_path: Path) -> None:
    service, workers = make_service(monkeypatch)
    terminal_session_id = start(service, tmp_path)
    flag = {"cancel": False}
    thread, box = run_in_thread(lambda: service.require(terminal_session_id, 1).read(
        is_cancelled=lambda: flag["cancel"],
        budget_chars=Constant.Tools.MAX_OUTPUT_CHARS,
        wait=TerminalWait(until="elapsed", timeout_ms=20000)))
    time.sleep(0.05)
    flag["cancel"] = True
    thread.join(1)
    assert box["result"].wait_result["end_reason"] == "cancelled"
    thread, box = run_in_thread(lambda: read(
        service, terminal_session_id, wait=TerminalWait(until="elapsed", timeout_ms=20000)))
    time.sleep(0.05)
    workers[0].exit(0)
    thread.join(1)
    assert box["result"].wait_result["end_reason"] == "session_ended"


def test_read_command_returned_waits_for_running_command(monkeypatch, tmp_path: Path) -> None:
    service, workers = make_service(monkeypatch, worker_type=ReadyWorker)
    terminal_session_id = start(service, tmp_path)
    idle = read(service, terminal_session_id, wait=TerminalWait(until="command_returned"))
    assert idle.wait_result["end_reason"] == "idle"
    workers[0].shell("command_started", command="sleep 1")
    thread, box = run_in_thread(lambda: read(
        service, terminal_session_id, wait=TerminalWait(until="command_returned", timeout_ms=5000)))
    time.sleep(0.05)
    workers[0].shell("command_returned", result={"success": False, "code": 2})
    thread.join(1)
    assert box["result"].wait_result["end_reason"] == "command_returned"
    assert "exit 2" in box["result"].text


@pytest.mark.parametrize(("success", "phrase"), [(True, "succeeded"), (False, "failed")])
def test_a_result_without_exit_code_is_reported_as_success_or_failure(
    monkeypatch, tmp_path: Path, success: bool, phrase: str
) -> None:
    """目的：只报成败的 shell（PowerShell 的 ``$?``，没有退出码）照实写成败。
    潜在缺陷：按退出码拼文案，Agent 读到 ``returned exit None``，分不清命令成没成。"""
    service, workers = make_service(monkeypatch, worker_type=ReadyWorker)
    terminal_session_id = start(service, tmp_path)
    workers[0].shell("command_started", command="Get-Item missing")
    thread, box = run_in_thread(lambda: read(
        service, terminal_session_id, wait=TerminalWait(until="command_returned", timeout_ms=5000)))
    time.sleep(0.05)
    workers[0].shell("command_returned", result={"success": success, "code": None, "code_kind": None})
    thread.join(1)
    assert f"`Get-Item missing` returned {phrase}" in box["result"].text
    assert "exit None" not in box["result"].text


@pytest.mark.parametrize("ending", ["session_exit", "prompt_back"])
def test_command_returned_only_counts_commands_that_really_ended(
    monkeypatch, tmp_path: Path, ending: str
) -> None:
    """目的：等命令返回时，只有确知结束才算返回。潜在缺陷：会话在命令运行中结束时，命令只是跟丢，
    却被报成 ``command_returned``，Agent 以为被打断的构建已经跑完。提示符回来（没收到返回事件）则确知
    结束，照常算返回。"""
    service, workers = make_service(monkeypatch, worker_type=ReadyWorker)
    terminal_session_id = start(service, tmp_path)
    workers[0].shell("command_started", command="npm run build")
    thread, box = run_in_thread(lambda: read(
        service, terminal_session_id, wait=TerminalWait(until="command_returned", timeout_ms=5000)))
    time.sleep(0.05)
    if ending == "session_exit":
        workers[0].exit(0)
    else:
        workers[0].prompt(cwd=str(tmp_path))
    thread.join(1)
    expected = "session_ended" if ending == "session_exit" else "command_returned"
    assert box["result"].wait_result["end_reason"] == expected
    status = "tracking_ended" if ending == "session_exit" else "ended"
    assert f"`npm run build` {status}" in box["result"].text


# ---------------------------------------------------------------- Agent 填入


def test_prefill_fills_the_prompt_without_running_it(monkeypatch, tmp_path: Path) -> None:
    """填入只把一行写进空提示符：worker 收到 prefill 帧，立即返回尾部，不等输出。"""
    service, workers = make_service(monkeypatch, worker_type=ReadyWorker)
    terminal_session_id = start(service, tmp_path)
    workers[0].screen(["$ "], cursor=(0, 2))
    prompt(workers[0])
    marks: list[dict[str, object]] = []
    runtime = service.require(terminal_session_id, 1)
    monkeypatch.setattr(runtime._stream, "publish", lambda name, **fields: marks.append(
        {"type": name, **fields}
    ))

    result = prefill(service, terminal_session_id, "echo hi")

    assert workers[0].writes == [{"type": "prefill", "text": "echo hi"}]
    assert result.prefilled == "echo hi"
    assert "input prefill `echo hi`" in result.text
    assert "runs only if the user presses Enter" in result.text
    assert {"type": "input_mark", "by": "agent"} in marks
    assert runtime._observation.prompt_input == "agent"


def test_second_prefill_on_the_same_prompt_is_rejected(monkeypatch, tmp_path: Path) -> None:
    """同一提示符至多填一次：这替代了旧的 operation_id 幂等缓存。"""
    service, workers = make_service(monkeypatch, worker_type=ReadyWorker)
    terminal_session_id = start(service, tmp_path)
    prompt(workers[0])
    prefill(service, terminal_session_id, "echo first")
    with pytest.raises(TerminalPrefillRejectedError, match="you already filled a command at this prompt"):
        prefill(service, terminal_session_id, "echo second")
    assert len(workers[0].writes) == 1


def test_failed_prefill_write_leaves_the_prompt_free(monkeypatch, tmp_path: Path) -> None:
    """入队失败（背压）时状态不变：不发 Agent 标注，同一提示符之后仍可再填。"""
    service, workers = make_service(monkeypatch, worker_type=ReadyWorker)
    terminal_session_id = start(service, tmp_path)
    prompt(workers[0])
    runtime = service.require(terminal_session_id, 1)
    marks: list[str] = []
    monkeypatch.setattr(runtime._stream, "publish", lambda name, **_fields: marks.append(name))

    def full(_worker: Any, _input: dict[str, Any]) -> None:
        raise TerminalWorkerBackpressureError("input queue is full")

    workers[0].on_write = full
    with pytest.raises(TerminalWorkerBackpressureError):
        prefill(service, terminal_session_id, "echo first")
    assert runtime._observation.prompt_input is None and "input_mark" not in marks
    workers[0].on_write = None
    prefill(service, terminal_session_id, "echo first")
    assert runtime._observation.prompt_input == "agent" and "input_mark" in marks


def test_user_typing_on_the_prompt_blocks_prefill_until_the_next_prompt(
    monkeypatch, tmp_path: Path
) -> None:
    service, workers = make_service(monkeypatch, worker_type=ReadyWorker)
    terminal_session_id = start(service, tmp_path)
    prompt(workers[0])
    service.require(terminal_session_id, 1).user_input(b"ec")
    with pytest.raises(TerminalPrefillRejectedError, match="the user is typing at this prompt"):
        prefill(service, terminal_session_id, "echo hi")
    service.require(terminal_session_id, 1).user_input(b"ho\r")  # 用户回车，命令结束回到提示符
    prompt(workers[0])
    prefill(service, terminal_session_id, "echo hi")
    assert workers[0].writes[-1] == {"type": "prefill", "text": "echo hi"}


@pytest.mark.parametrize(
    ("typed", "alternate", "line_taken"),
    [
        (b"ls", False, True),  # 敲了没回车：行编辑器会把它读进新提示符那一行
        (b"\x1b[A", False, True),  # 方向键：会调出历史，行也不空
        (b"y\r", False, False),  # 回答了命令的提问：程序读走了
        (b"ls\x03", False, False),  # Ctrl-C：tty 丢弃输入
        (b"ls\x15", False, False),  # Ctrl-U：删掉整行
        (b"ls\x7f\x7f", False, False),  # 退格删光
        (b"q", True, False),  # 全屏程序自己消费的按键
    ],
    ids=["typed", "arrow", "answered", "ctrl-c", "ctrl-u", "erased", "fullscreen"],
)
def test_keys_typed_while_a_command_runs_decide_whether_the_next_prompt_is_empty(
    monkeypatch, tmp_path: Path, typed: bytes, alternate: bool, line_taken: bool
) -> None:
    """提示符标记只说明 shell 回到输入阶段：命令运行时敲的、没回车的字还在 tty 里，会被行编辑器读进新的一行，
    这时 Agent 再填就会拼在用户的字后面（修复前真实复现为 ``lsecho hi``）。"""
    service, workers = make_service(monkeypatch, worker_type=ReadyWorker)
    terminal_session_id = start(service, tmp_path)
    runtime = service.require(terminal_session_id, 1)
    prompt(workers[0])
    runtime.user_input(b"make\r")
    workers[0].shell("command_started", command="make")
    if alternate:
        workers[0].screen(["~"], alternate=True)
    runtime.user_input(typed)
    if alternate:
        workers[0].screen(["$ make"], cursor=(1, 0))
    workers[0].shell("command_returned", result={"success": True, "code": 0})
    prompt(workers[0])

    assert runtime.accepts_prefill is (not line_taken)
    if line_taken:
        with pytest.raises(TerminalPrefillRejectedError, match="the user is typing at this prompt"):
            prefill(service, terminal_session_id, "echo hi")


def test_prefill_rejected_while_a_command_runs_or_without_integration(
    monkeypatch, tmp_path: Path
) -> None:
    service, workers = make_service(monkeypatch, worker_type=ReadyWorker)
    terminal_session_id = start(service, tmp_path)
    prompt(workers[0])
    workers[0].shell("command_started", command="sleep 1")
    with pytest.raises(TerminalPrefillRejectedError, match="command is running"):
        prefill(service, terminal_session_id, "ls")

    off_service, _ = make_service(monkeypatch)
    off_session = start(off_service, tmp_path, session_id=2)
    with pytest.raises(TerminalPrefillRejectedError, match="no shell integration"):
        prefill(off_service, off_session, "ls", session_id=2)


def test_prefill_on_an_ended_session_reports_the_session_state(monkeypatch, tmp_path: Path) -> None:
    """会话结束后填入按会话状态拒绝，不误报成「有命令在运行」，也不写 worker。"""
    service, workers = make_service(monkeypatch, worker_type=ReadyWorker)
    terminal_session_id = start(service, tmp_path)
    prompt(workers[0])
    workers[0].exit(0)
    with pytest.raises(TerminalSessionStateError, match="terminal session is exited"):
        prefill(service, terminal_session_id, "ls")
    assert workers[0].writes == []


def test_command_started_by_the_user_after_a_prefill(monkeypatch, tmp_path: Path) -> None:
    """Agent 只填行；回车由用户按，命令的发起方因此记为用户。"""
    service, workers = make_service(monkeypatch, worker_type=ReadyWorker)
    terminal_session_id = start(service, tmp_path)
    prompt(workers[0])
    prefill(service, terminal_session_id, "echo PREFILLED")
    user_enter(service.require(terminal_session_id, 1))
    # 真实 worker 的 command_started 在用户按键之后才到达；假替身按同一顺序显式发送。
    workers[0].shell("command_started", command="echo PREFILLED")
    assert "started by user" in read(service, terminal_session_id).text


def test_write_arguments_reject_line_breaks_and_control_characters() -> None:
    from pydantic import ValidationError

    from app.tools.tool_models import TerminalWriteArgs

    assert TerminalWriteArgs(terminal_id="s", command="echo hi").command == "echo hi"
    for bad in ["a\nb", "a\rb", "a\x1bb", "a\x03b"]:
        with pytest.raises(ValidationError):
            TerminalWriteArgs(terminal_id="s", command=bad)
    with pytest.raises(ValidationError):
        TerminalWriteArgs.model_validate({"terminal_id": "s", "command": "x", "input": {}})


def test_resize_is_forwarded_and_geometry_follows_screen(monkeypatch, tmp_path: Path) -> None:
    service, workers = make_service(monkeypatch)
    terminal_session_id = start(service, tmp_path)
    service.require(terminal_session_id, 1).resize(40, 120)
    assert workers[0].resizes == [(40, 120)]
    workers[0].screen(["$ "], size=(40, 120))
    assert geometry(service, terminal_session_id) == (40, 120)


# ---------------------------------------------------------------- 全屏程序（备用屏幕）


def test_full_screen_app_reads_screen_view_and_keeps_line_numbers(monkeypatch, tmp_path):
    service, workers = make_service(monkeypatch)
    terminal_session_id = start(service, tmp_path)
    workers[0].screen(["$ echo a", "a", "$ "], cursor=(2, 2))
    before = read(service, terminal_session_id, start_line=1, limit=3).text

    # 用户在终端里打开了全屏程序：屏幕切到备用屏幕，主屏逻辑行冻结。
    workers[0].screen(["1", "2", "3", ":"], cursor=(3, 1), alternate=True)
    opened = read(service, terminal_session_id)
    assert opened.screen and opened.lines is None
    assert "full-screen app" in opened.text and "s1│1\ns2│2\ns3│3\ns4│:" in opened.text
    assert "cursor s4" in opened.text

    # 逻辑行号不被屏幕行占用：start_line 仍读到进入前的主屏。
    frozen = read(service, terminal_session_id, start_line=1, limit=3)
    assert not frozen.screen and frozen.text.splitlines()[-3:] == before.splitlines()[-3:]

    # 用户退出全屏程序后回到主屏视图。
    workers[0].screen(["$ echo a", "a", "$ "], cursor=(2, 2))
    back = read(service, terminal_session_id)
    assert not back.screen and "s1│" not in back.text


def test_match_in_full_screen_app_scans_the_whole_screen(monkeypatch, tmp_path):
    service, workers = make_service(monkeypatch)
    terminal_session_id = start(service, tmp_path)
    workers[0].screen(["top", "PID CMD", "1 init"], cursor=(0, 0), alternate=True)
    result = read(service, terminal_session_id, wait=TerminalWait(until="match", pattern="init"))
    assert result.wait_result == {
        "until": "match", "end_reason": "matched", "matched_screen_row": 3
    }
    assert "wait=match → matched at s3" in result.text


def test_user_input_in_full_screen_app_is_flagged_without_line_marks(monkeypatch, tmp_path):
    service, workers = make_service(monkeypatch)
    terminal_session_id = start(service, tmp_path)
    workers[0].screen(["~", "~", ":"], cursor=(2, 1), alternate=True)
    service.require(terminal_session_id, 1).user_input(b"j")
    text = read(service, terminal_session_id).text
    assert "user typed in this app" in text and "user typed lines" not in text
    assert "user typed" not in read(service, terminal_session_id, tail=3).text


# ---------------------------------------------------------------- 并发与握手


class SlowStartWorker(FakeWorker):
    """握手阻塞到测试放行，用来验证握手期间不持会话锁。"""

    release = threading.Event()
    entered = threading.Event()

    def start(self, spec: Any, cwd: str, on_event: Any) -> None:
        type(self).entered.set()
        assert type(self).release.wait(5)
        super().start(spec, cwd, on_event)


@pytest.fixture
def slow_start() -> Any:
    SlowStartWorker.release = threading.Event()
    SlowStartWorker.entered = threading.Event()
    yield SlowStartWorker
    SlowStartWorker.release.set()


def test_handshake_does_not_block_projection_or_input(monkeypatch, tmp_path, slow_start) -> None:
    service, workers = make_service(monkeypatch, worker_type=slow_start)
    thread, box = run_in_thread(lambda: start(service, tmp_path))
    assert slow_start.entered.wait(2)
    terminal_session_id = str(session_entries(service, 1)[0]["terminalSessionId"])
    began = time.monotonic()
    [entry] = session_entries(service, 1)
    assert entry["status"] == "starting"
    # 启动期间的按键与尺寸照常交给 worker 的有序队列（握手后才发出，见 worker 客户端用例）。
    assert service.require(terminal_session_id, 1).user_input(b"x") == "accepted"
    service.require(terminal_session_id, 1).resize(30, 100)
    assert time.monotonic() - began < 1
    assert workers[0].resizes == [(30, 100)]
    assert [w["type"] for w in workers[0].writes] == ["raw"]
    slow_start.release.set()
    thread.join(2)
    assert box["result"] == terminal_session_id
    assert session_entries(service, 1)[0]["status"] == "running"


def test_close_during_handshake_disposes_after_start_returns(
    monkeypatch, tmp_path, slow_start
) -> None:
    service, workers = make_service(monkeypatch, worker_type=slow_start)
    thread, box = run_in_thread(lambda: start(service, tmp_path))
    assert slow_start.entered.wait(2)
    terminal_session_id = str(session_entries(service, 1)[0]["terminalSessionId"])
    closer, closed = run_in_thread(lambda: service.close(terminal_session_id, session_id=1))
    time.sleep(0.2)
    # 终态已迁移，但 worker 要等握手结束才关闭，不在 start 半途被关。
    assert session_entries(service, 1)[0]["status"] == "closed"
    assert not workers[0].closed and closer.is_alive()
    slow_start.release.set()
    thread.join(2)
    closer.join(2)
    assert workers[0].closed
    assert closed["result"].status == "closed"
    assert box["result"] == terminal_session_id


def test_user_input_backpressure_leaves_typing_and_marks_unchanged(monkeypatch, tmp_path) -> None:
    service, workers = make_service(monkeypatch)
    terminal_session_id = start(service, tmp_path)

    def full(worker: FakeWorker, input: dict[str, Any]) -> None:
        raise TerminalWorkerBackpressureError("terminal worker input queue is full")

    workers[0].on_write = full
    with pytest.raises(TerminalWorkerBackpressureError):
        service.require(terminal_session_id, 1).user_input(b"a")
    text = read(service, terminal_session_id).text
    assert "user is typing" not in text and "user typed" not in text


def test_prefill_pending_is_projected_until_the_user_takes_over(monkeypatch, tmp_path: Path) -> None:
    """「待回车」进会话条目：填入置真并重投影；用户第一下按键翻回假、再重投影一次；新提示符也清掉。"""
    changes: list[int] = []
    service, workers = make_service(monkeypatch, worker_type=ReadyWorker, on_changed=changes.append)
    terminal_session_id = start(service, tmp_path)
    prompt(workers[0])
    runtime = service.require(terminal_session_id, 1)
    assert session_entries(service)[0]["prefillPending"] is False

    baseline = len(changes)
    prefill(service, terminal_session_id, "npm login")
    wait_until(lambda: len(changes) > baseline)
    assert session_entries(service)[0]["prefillPending"] is True
    assert runtime.accepts_prefill is False

    after_fill = len(changes)
    runtime.user_input(b"x")
    wait_until(lambda: len(changes) > after_fill)
    assert session_entries(service)[0]["prefillPending"] is False
    # 之后的按键不再翻转，也不再重投影。
    settled = len(changes)
    runtime.user_input(b"y")
    time.sleep(0.05)
    assert len(changes) == settled

    runtime.user_input(b"\r")
    prompt(workers[0])
    assert runtime.accepts_prefill is True
    prefill(service, terminal_session_id, "ls")
    prompt(workers[0])  # 用户按了回车、命令结束回到提示符
    assert session_entries(service)[0]["prefillPending"] is False


def test_wait_for_prompt_settles_on_prompt_or_when_it_cannot_come(monkeypatch, tmp_path: Path) -> None:
    service, workers = make_service(monkeypatch, worker_type=ReadyWorker)
    runtime = service.require(start(service, tmp_path), 1)
    threading.Timer(0.05, lambda: prompt(workers[0])).start()
    assert runtime.wait_for_prompt(2.0, lambda: False) == "settled"

    silent = service.require(start(service, tmp_path), 1)
    assert silent.wait_for_prompt(0.05, lambda: False) == "timeout"
    assert silent.wait_for_prompt(2.0, lambda: True) == "cancelled"

    # 没有集成就等不到提示符：立刻收场，由填入准入给出准确原因（make_service 换掉了 worker 构造，放最后）。
    no_integration, _ = make_service(monkeypatch)
    plain = no_integration.require(start(no_integration, tmp_path), 1)
    assert plain.wait_for_prompt(2.0, lambda: False) == "settled"


def test_prefill_waits_for_the_line_editor_to_open_bracketed_paste(monkeypatch, tmp_path: Path) -> None:
    """填入只以粘贴送达：提示符标记到了、粘贴模式还没开（zsh 的标记早于 ZLE 就绪）时不准入，新开终端
    就等到它开；宽限期内一直不开（如 macOS 自带的 bash 3.2），不白等满总时限，准入给出原因。"""
    monkeypatch.setattr(Constant.Terminal, "PREFILL_PASTE_GRACE_SECONDS", 0.2)
    service, workers = make_service(monkeypatch, worker_type=ReadyWorker)
    runtime = service.require(start(service, tmp_path), 1)
    workers[0].shell("shell_prompt", cwd="/w")
    assert runtime.accepts_prefill is False
    with pytest.raises(TerminalPrefillRejectedError, match="bracketed paste off"):
        prefill(service, runtime.terminal_session_id, "ls")
    assert workers[0].writes == []

    # 行编辑器随后开启粘贴模式：等待就此结束，填入照常。
    threading.Timer(0.05, lambda: workers[0].prompt(cwd="/w")).start()
    started = time.monotonic()
    assert runtime.wait_for_prompt(5.0, lambda: False) == "settled"
    assert time.monotonic() - started < 0.2
    assert runtime.accepts_prefill is True

    paste_less = service.require(start(service, tmp_path), 1)
    workers[1].shell("shell_prompt", cwd="/w")
    started = time.monotonic()
    assert paste_less.wait_for_prompt(5.0, lambda: False) == "settled"
    assert 0.2 <= time.monotonic() - started < 1.0
    assert paste_less.accepts_prefill is False


def test_prefill_the_worker_could_not_write_is_withdrawn(monkeypatch, tmp_path: Path) -> None:
    """准入后、worker 写入前用户按了回车（shell 收下那一行、关了粘贴模式）：worker 拒绝写入，
    「Agent 填过」随之撤掉并重投影，界面不残留「待回车」；用户已接手的行不受影响。"""
    changes: list[int] = []
    service, workers = make_service(monkeypatch, worker_type=ReadyWorker, on_changed=changes.append)
    runtime = service.require(start(service, tmp_path), 1)
    prompt(workers[0])
    prefill(service, runtime.terminal_session_id, "npm login")
    wait_until(lambda: session_entries(service)[0]["prefillPending"] is True)

    baseline = len(changes)
    workers[0].emit({"type": "error", "code": "prefill_rejected", "message": "bracketed paste is off"})
    assert runtime.prefill_pending is False
    wait_until(lambda: len(changes) > baseline)
    assert session_entries(service)[0]["prefillPending"] is False
    assert runtime.accepts_prefill is True

    prefill(service, runtime.terminal_session_id, "ls")
    runtime.user_input(b"x")
    workers[0].emit({"type": "error", "code": "prefill_rejected", "message": "bracketed paste is off"})
    assert runtime._observation.prompt_input == "user"


def test_start_rejects_a_workspace_directory_that_is_gone(monkeypatch, tmp_path: Path) -> None:
    """终端面板与 terminal_write 两条新建路径共用这里的目录校验：不起 worker、给出明确错误。"""
    service, workers = make_service(monkeypatch)
    with pytest.raises(TerminalError, match="invalid terminal cwd"):
        service.start(session_id=1, cwd=str(tmp_path / "moved-away"))
    assert workers == [] and service.session_runtimes(1) == []
