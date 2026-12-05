"""终端工具的执行编排：用可控执行后端覆盖前后台交接，不依赖 shell 或真实子进程。"""

from __future__ import annotations

import threading
import time
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
from types import SimpleNamespace

import pytest

from app.common.config.constant import Constant
from app.common.path.system_cosir import session_scratch_dir
from app.core.tool.schemas import ToolExecutionContext
from app.core.workflow.cancel.run_cancellation_registry import cancellation_registry
from app.core.workflow.cancel.stop_cause import StopCause
from app.tools.terminal_runtime.command.execution_result import ExecutionResult
from app.tools.terminal_runtime.permissions.sandbox_capability import SandboxCapability
from app.tools.tool_handler.terminal import execute_terminal as terminal_module
from app.tools.tool_handler.terminal.command_conclusion import CommandConclusion
from app.tools.tool_handler.terminal.command_job import CommandJob
from app.tools.tool_handler.terminal.command_results import command_results
from app.tools.tool_handler.terminal.execute_terminal import ExecuteTerminalTool
from app.tools.tool_models.terminal.execute_terminal_args import LONG_FOREGROUND_S
from tests.command_job_fakes import patch_enqueue
from tests.live_cold_support import registered
from tests.platform_marks import cross_platform

pytestmark = cross_platform


class _Command:
    def __init__(self) -> None:
        self.started = threading.Event()
        self.release = threading.Event()
        self.stopped = threading.Event()
        self.thread: threading.Thread | None = None
        self.error: Exception | None = None
        self.timeout: float | None = None

    def execute(self, command, cwd, timeout, output, **kwargs) -> ExecutionResult:
        self.cwd = cwd
        self.timeout = timeout
        self.kwargs = kwargs
        self.thread = threading.current_thread()
        self.started.set()
        assert self.release.wait(5)
        if self.error is not None:
            raise self.error
        output.feed(command.encode())
        output.finish()
        if self.stopped.is_set():
            return ExecutionResult(end="cancelled")
        return ExecutionResult(end="exited", exit_code=0)

    def stop(self) -> None:
        self.stopped.set()
        self.release.set()

    def join(self) -> None:
        assert self.started.wait(2)
        assert self.thread is not None
        self.thread.join(2)
        assert not self.thread.is_alive()


@pytest.fixture(autouse=True)
def mock_sandbox_capability(monkeypatch):
    supported = SandboxCapability(status="supported")
    monkeypatch.setattr(terminal_module, "worker_sandbox", SimpleNamespace(settle=lambda: supported))


@pytest.fixture
def command(monkeypatch):
    command = _Command()
    monkeypatch.setattr(terminal_module, "LocalExecutionBackend", lambda: command)
    monkeypatch.setattr(terminal_module.LiveOutputChannel, "open", lambda _: None)
    yield command
    command.stop()
    if command.thread is not None:
        command.join()
    command_results.drop_session(1)
    cancellation_registry.consume(1)


@pytest.fixture
def pool(command):
    with ThreadPoolExecutor(max_workers=2) as executor:
        try:
            yield executor
        finally:
            command.release.set()


@pytest.fixture
def delivered(monkeypatch):
    calls = []

    def deliver(session_id, tool_call_id, conclusion):
        calls.append((tool_call_id, conclusion))

    patch_enqueue(monkeypatch, deliver)
    return calls


def _execute(tmp_path: Path, *, background=False, call_id="call-1", tool=None):
    return (tool or ExecuteTerminalTool()).execute(
        command=call_id,
        intent="test command",
        background=background,
        execution_context=ToolExecutionContext(
            session_id=1,
            run_id=2, turn=1,
            workspace_id=1,
            workspace_root=tmp_path,
            step_id="step-1",
            tool_call_id=call_id,
        ),
    )


def _wait_delivered() -> None:
    """后台结论由登记表的投递线程回投：等这个 Session 没有未交付的工作。"""
    deadline = time.monotonic() + 2
    while command_results.has_work(1):
        assert time.monotonic() < deadline, "not delivered"
        time.sleep(0.01)


def _wait_registered(call_id="call-1") -> None:
    deadline = time.monotonic() + 2
    while not registered(command_results, 1, call_id):
        assert time.monotonic() < deadline, "not registered"
        time.sleep(0.01)


@pytest.mark.parametrize(("background", "expected"), [(True, None), (False, 300.0)])
def test_only_background_commands_run_without_a_timeout_by_default(
    tmp_path,
    command,
    pool,
    delivered,
    background,
    expected,
):
    """后台命令属于 Session、缺省不限时（开发服务器要常驻）；前台缺省仍是 300 秒。"""
    result = pool.submit(_execute, tmp_path, background=background)
    assert command.started.wait(2)
    assert command.timeout == expected
    if background:
        assert "no timeout" in (result.result(timeout=2).content or "")
    command.release.set()
    result.result(timeout=2)
    command.join()


def test_foreground_returns_result_without_delivery(tmp_path, command, pool, delivered):
    result = pool.submit(_execute, tmp_path)
    _wait_registered()
    assert not result.done()
    command.release.set()
    observation = result.result(timeout=2)
    assert observation.status == "success" and observation.background is None
    assert observation.content == "[exit_code=0]\ncall-1\n"
    assert delivered == [] and not registered(command_results, 1, "call-1")


# 目的：前台跑满门槛的命令在结果里提醒模型下次放后台，转到后台的不提醒；潜在缺陷：提醒跟着结论进了后台回投、
# 用户转后台后模型被误说成「前台跑了很久」、提醒加在末尾被预算截掉。门槛压到 0，用真实等待走完两条路。
@pytest.fixture
def instant_threshold(monkeypatch):
    from app.tools.tool_handler.terminal import command_conclusion

    monkeypatch.setattr(command_conclusion, "LONG_FOREGROUND_S", 0.0)


def test_long_foreground_command_reminds_the_model_to_use_background(
    tmp_path, command, pool, delivered, instant_threshold
):
    result = pool.submit(_execute, tmp_path)
    _wait_registered()
    command.release.set()
    content = result.result(timeout=2).content or ""
    assert content.startswith("This ran ") and "background=true" in content.splitlines()[0]
    assert content.splitlines()[1] == "[exit_code=0]"


def test_detached_command_result_carries_no_foreground_reminder(
    tmp_path, command, pool, delivered, instant_threshold
):
    result = pool.submit(_execute, tmp_path)
    _wait_registered()
    assert command_results.detach(1, "call-1") == "detached"
    result.result(timeout=2)
    command.release.set()
    command.join()
    _wait_delivered()
    assert "foreground" not in delivered[0][1].to_background_result("call-1").tool_result


# 前台提醒与停止说明共用正文开头那一格：被停下、超时的不提醒（各有自己的说明），门槛以下不提醒。
@pytest.mark.parametrize("end", ["cancelled", "timed_out", "start_failed", "worker_failed"])
def test_only_commands_that_ended_on_their_own_get_the_foreground_reminder(end) -> None:
    conclusion = CommandConclusion(end, f"[{end}]")
    assert conclusion.held_in_foreground(600) is conclusion


def test_foreground_reminder_starts_at_the_threshold() -> None:
    finished = CommandConclusion("exited", "[exit_code=0]\nok")
    assert finished.held_in_foreground(LONG_FOREGROUND_S - 1) is finished
    content = finished.held_in_foreground(LONG_FOREGROUND_S).to_observation().content or ""
    assert content.endswith("\n[exit_code=0]\nok") and f"{LONG_FOREGROUND_S:.0f}s" in content


def test_commands_get_the_session_scratch_dir_as_environment_variable(tmp_path, command, pool):
    """提示词让模型在命令里用 COSIR_SCRATCH_DIR，不必抄绝对路径；值只给这一条命令。"""
    result = pool.submit(_execute, tmp_path)
    assert command.started.wait(2)
    assert command.kwargs["extra_env"] == {
        key: str(session_scratch_dir(1)) for key in ("COSIR_SCRATCH_DIR", "TMPDIR", "TMP", "TEMP")
    }
    command.release.set()
    result.result(timeout=2)
    command.join()


def test_commands_start_in_the_writable_root_unless_a_workdir_is_given(tmp_path, command, pool):
    """缺省工作目录是 Session 的可写根；显式 workdir 仍按工作区根解析，可以落在可写根之外。"""
    (tmp_path / "pkg").mkdir()
    (tmp_path / "docs").mkdir()
    command.release.set()

    def run(workdir):
        return ExecuteTerminalTool().execute(
            command="pwd",
            workdir=workdir,
            execution_context=ToolExecutionContext(
                session_id=1,
                run_id=2, turn=1,
                workspace_id=1,
                workspace_root=tmp_path,
                step_id="step-1",
                tool_call_id="call-1",
                writable_subpath="pkg",
            ),
        )

    assert pool.submit(run, None).result(timeout=2).status == "success"
    assert Path(command.cwd) == (tmp_path / "pkg").resolve()
    assert pool.submit(run, "docs").result(timeout=2).status == "success"
    assert Path(command.cwd) == (tmp_path / "docs").resolve()


def test_background_returns_placeholder_and_delivers_later(tmp_path, command, delivered):
    observation = _execute(tmp_path, background=True)
    assert observation.background is not None and not observation.suspend
    assert observation.background.label == "test command"
    assert command_results.live_background(1) == {"call-1": observation.background}
    command.release.set()
    command.join()
    _wait_delivered()
    assert len(delivered) == 1
    assert delivered[0][0] == "call-1" and delivered[0][1].end == "exited"


@pytest.mark.parametrize("background", [False, True])
def test_fast_command_starts_after_registration_and_delivers(
    tmp_path,
    command,
    monkeypatch,
    delivered,
    background,
):
    register = command_results.register

    def before_spawn(*args, **kwargs):
        assert not command.started.is_set()
        return register(*args, **kwargs)

    monkeypatch.setattr(command_results, "register", before_spawn)
    command.release.set()
    observation = _execute(tmp_path, background=background)
    command.join()
    _wait_delivered()
    assert bool(observation.background) is background
    if background:
        assert len(delivered) == 1 and delivered[0][1].end == "exited"
    else:
        assert observation.status == "success" and delivered == []


def test_detach_keeps_running_and_delivers_once(tmp_path, command, pool, delivered):
    result = pool.submit(_execute, tmp_path)
    _wait_registered()
    assert command_results.detach(1, "call-1") == "detached"
    observation = result.result(timeout=2)
    assert observation.background is not None and not observation.suspend
    assert "the user moved" in observation.content
    assert not command.stopped.is_set() and delivered == []
    command.release.set()
    command.join()
    _wait_delivered()
    assert len(delivered) == 1 and delivered[0][0] == "call-1"


@pytest.mark.parametrize("withdraw", [False, True], ids=["completed", "withdrawn"])
def test_detach_before_waiter_returns_keeps_placeholder(
    tmp_path,
    command,
    pool,
    monkeypatch,
    delivered,
    withdraw,
):
    entered, release = threading.Event(), threading.Event()
    wait = CommandJob.wait

    def paused_wait(job, timeout):
        entered.set()
        assert release.wait(2)
        return wait(job, timeout)

    monkeypatch.setattr(CommandJob, "wait", paused_wait)
    result = pool.submit(_execute, tmp_path)
    try:
        assert entered.wait(2)
        assert command_results.detach(1, "call-1") == "detached"
        if withdraw:
            command_results.withdraw_calls(1, ["call-1"])
        else:
            command.release.set()
        command.join()
    finally:
        release.set()
    observation = result.result(timeout=2)
    _wait_delivered()
    assert observation.background is not None and "the user moved" in observation.content
    assert len(delivered) == (0 if withdraw else 1)


@pytest.mark.parametrize("background", [False, True])
def test_execution_exception_finishes_the_call(tmp_path, command, delivered, background):
    command.error = OSError("worker offline")
    command.release.set()
    observation = _execute(tmp_path, background=background)
    command.join()
    _wait_delivered()
    if background:
        assert observation.background is not None
        assert delivered[0][1].end == "worker_failed"
    else:
        assert observation.status == "error" and "[outcome_unknown]" in observation.content
        assert delivered == []


@pytest.mark.parametrize("stop_run", [False, True], ids=["single_cancel", "run_cancel"])
def test_foreground_cancel_stops_command_and_waits_for_result(
    tmp_path,
    command,
    pool,
    delivered,
    stop_run,
):
    result = pool.submit(_execute, tmp_path)
    _wait_registered()
    if stop_run:
        cancellation_registry.request_cancel(1, "user")
    else:
        assert command_results.request_cancel(1, "call-1", StopCause.USER_STOPPED_CALL)
    observation = result.result(timeout=2)
    assert command.stopped.is_set()
    assert observation.status == "cancelled" and observation.background is None
    assert delivered == []


def test_parent_stop_drops_background_result(tmp_path, command, delivered):
    _execute(tmp_path, background=True)
    dropped = command_results.recall_session(1)
    assert dropped["call-1"]["output"] == "call-1"
    command.join()
    assert command.stopped.is_set() and delivered == []


def test_same_tool_instance_keeps_overlapping_calls_independent(
    tmp_path,
    command,
    pool,
    monkeypatch,
    delivered,
):
    tool = ExecuteTerminalTool()
    first = pool.submit(_execute, tmp_path, tool=tool)
    _wait_registered()
    assert command_results.detach(1, "call-1") == "detached"
    assert first.result(timeout=2).background is not None
    second = _Command()
    monkeypatch.setattr(terminal_module, "LocalExecutionBackend", lambda: second)
    result = pool.submit(_execute, tmp_path, call_id="call-2", tool=tool)
    try:
        _wait_registered("call-2")
        command.release.set()
        command.join()
        # call-1 的结论由投递线程回投；call-2 还在登记表里，不能按「没有未交付工作」等。
        deadline = time.monotonic() + 2
        while not delivered:
            assert time.monotonic() < deadline, "call-1 not delivered"
            time.sleep(0.01)
        assert not result.done() and registered(command_results, 1, "call-2")
        assert len(delivered) == 1 and delivered[0][0] == "call-1"
        second.release.set()
        observation = result.result(timeout=2)
        assert observation.content == "[exit_code=0]\ncall-2\n"
        assert observation.background is None and len(delivered) == 1
    finally:
        second.stop()
        result.result(timeout=2)
        second.join()


class _NoisyCommand:
    """立即结束、带大量输出的后端：只为模型正文的预算口径。"""

    def __init__(self, text: str, result: ExecutionResult) -> None:
        self.text, self.result = text, result

    def execute(self, _command, _cwd, _timeout, output, **_kwargs) -> ExecutionResult:
        output.feed(self.text.encode())
        output.finish()
        return self.result

    def stop(self) -> None:
        pass


def _lines_totalling(chars: int) -> str:
    line = "x" * 39 + "\n"
    return line * (chars // len(line))


@pytest.mark.parametrize(
    "result",
    [
        ExecutionResult(end="exited", exit_code=1),
        ExecutionResult(end="timed_out"),
        ExecutionResult(end="worker_failed", failure="the terminal worker stopped unexpectedly"),
    ],
    ids=lambda result: result.end,
)
@pytest.mark.parametrize(
    "output_chars",
    [
        CommandConclusion.output_budget(Constant.Tools.MAX_OUTPUT_CHARS) - 40,  # 刚好不溢出
        CommandConclusion.output_budget(Constant.Tools.MAX_OUTPUT_CHARS) + 40,  # 刚好溢出
        200_000,  # 远超预算
    ],
)
@pytest.mark.parametrize("background", [False, True])
def test_model_text_fits_the_channel_once_whatever_the_ending(
    tmp_path, monkeypatch, delivered, result, output_chars, background
):
    """目的：执行器的通用预算对本工具恒为空操作。潜在缺陷：结局提示在裁剪之后才追加，正文越过上限，
    通用预算再截一次、切掉中段指向全文文件的标记，并另写一份截断后的 artifact。"""
    from app.core.tool.execute.tool_output_budget import ToolOutputBudget

    text = _lines_totalling(output_chars)
    monkeypatch.setattr(
        terminal_module, "LocalExecutionBackend", lambda: _NoisyCommand(text, result)
    )
    monkeypatch.setattr(terminal_module.LiveOutputChannel, "open", lambda _: None)
    context = ToolExecutionContext(
        session_id=1,
        run_id=2, turn=1,
        workspace_id=1,
        workspace_root=tmp_path,
        step_id="step-1",
        tool_call_id="call-1",
    )
    try:
        observation = ExecuteTerminalTool().execute(
            command="noisy", background=background, execution_context=context
        )
        if background:
            deadline = time.monotonic() + 2
            while not delivered:
                assert time.monotonic() < deadline, "not delivered"
                time.sleep(0.01)
            content = delivered[0][1].to_background_result("call-1").tool_result
        else:
            content = observation.content or ""
            assert ToolOutputBudget().apply(observation, context) is observation
    finally:
        command_results.drop_session(1)

    assert len(content) <= Constant.Tools.MAX_OUTPUT_CHARS
    assert content.startswith(result.end_marker())
    artifacts = session_scratch_dir(1) / "tool-outputs"
    overflowed = output_chars > CommandConclusion.output_budget(Constant.Tools.MAX_OUTPUT_CHARS)
    if overflowed:
        [log] = list(artifacts.iterdir())  # 只有命令自己的全文文件，没有兜底写的副本
        assert log.read_text(encoding="utf-8") == text
        assert content.count("[output truncated:") == 1
        assert str(log) in content
    else:
        assert not artifacts.exists()
        assert text in content
    from app.tools.tool_handler.terminal import command_conclusion

    hint = command_conclusion._END_HINTS.get(result.end)
    if hint is not None:
        assert content.endswith(hint)


@pytest.mark.parametrize("background", [False, True])
def test_refused_registration_returns_cancelled_without_a_placeholder(
    tmp_path,
    command,
    delivered,
    background,
):
    """Session 正被收回时登记被拒：作业已停下，工具按取消返回，不写一张没人结算的后台占位。"""
    cancellation_registry.request_cancel(1, "parent")
    observation = _execute(tmp_path, background=background)
    assert not command.started.is_set()
    assert not command.stopped.is_set()
    assert observation.status == "cancelled" and observation.background is None
    assert delivered == []


def test_run_cancel_right_after_detach_keeps_the_command_running(
    tmp_path,
    command,
    pool,
    monkeypatch,
    delivered,
):
    """转后台后、等待线程下一次检查之前 Run 被用户停止：已转后台的命令不受影响（两者在登记表锁内的
    裁决见 ``test_command_results`` 的 ``cancel_foreground`` 用例）。"""
    entered, release = threading.Event(), threading.Event()
    wait = CommandJob.wait

    def paused_wait(job, timeout):
        if timeout is not None:
            entered.set()
            assert release.wait(2)
        return wait(job, timeout)

    monkeypatch.setattr(CommandJob, "wait", paused_wait)
    result = pool.submit(_execute, tmp_path)
    try:
        assert entered.wait(2)
        assert command_results.detach(1, "call-1") == "detached"
        cancellation_registry.request_cancel(1, "user")
    finally:
        release.set()
    observation = result.result(timeout=2)
    assert observation.background is not None and "the user moved" in observation.content
    assert not command.stopped.is_set()
    command.release.set()
    command.join()
    # 结论由登记表的投递线程回投：命令线程结束不代表已经投递，等登记表交付完。
    _wait_delivered()
    assert len(delivered) == 1
