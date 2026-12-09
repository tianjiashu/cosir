"""``terminal_read`` / ``terminal_write`` 的观察把画面里的文件原文记为已读证据。

比对的是模型逐字看到的行（去掉 ``行号│`` / ``s<行>│`` 前缀、按渲染裁剪），候选命令取画面里有输出的
命令（交互终端按 shell 集成的命令区间，全屏视图取正在执行的命令，运行中的 ``execute_terminal`` 取它自己）。
"""

from __future__ import annotations

import uuid
from pathlib import Path
from typing import Any

import pytest
from terminal_test_support import ReadyWorker, make_service

from app.common.config.constant import Constant
from app.core.tool.schemas import ToolExecutionContext, ToolObservation
from app.service import depends
from app.tools.file_system.facts.file_facts import FileFacts
from app.tools.file_system.facts.file_read import FileRead
from app.tools.terminal_runtime.command.running_command_registry import running_commands
from app.tools.tool_handler.terminal.terminal_read import TerminalReadTool
from app.tools.tool_handler.terminal.terminal_write import TerminalWriteTool
from tests.platform_marks import cross_platform

pytestmark = cross_platform

_SESSION_ID = 1


@pytest.fixture
def tool_service(monkeypatch: pytest.MonkeyPatch):
    service, workers = make_service(monkeypatch, worker_type=ReadyWorker)
    monkeypatch.setattr(depends, "get_terminal_session_service", lambda: service)
    monkeypatch.setattr(
        "app.tools.tool_handler.terminal.terminal_read.call_stop_cause",
        lambda session_id, tool_call_id: None,
    )
    yield service, workers
    for command in running_commands.session_commands(_SESSION_ID):
        running_commands.finish(_SESSION_ID, command.terminal_id, None)
    service.shutdown()


def _context(tmp_path: Path) -> ToolExecutionContext:
    return ToolExecutionContext(
        step_id="step-1",
        session_id=_SESSION_ID,
        workspace_id=1,
        workspace_root=tmp_path,
        run_id=5,
        turn=1,
        tool_call_id=f"call-{uuid.uuid4().hex}",
    )


def _reads(observation: ToolObservation) -> tuple[FileRead, ...]:
    assert observation.status == "success", observation.content
    if observation.facts is None:
        return ()
    assert observation.facts.file_facts is not None
    return FileFacts.model_validate(observation.facts.file_facts).reads


def _read(tmp_path: Path, terminal_id: str, **kwargs: Any) -> ToolObservation:
    return TerminalReadTool().execute(
        terminal_id=terminal_id, execution_context=_context(tmp_path), **kwargs
    )


def _start_session(service: Any, workers: Any, tmp_path: Path) -> tuple[str, Any]:
    runtime = service.start(  # noqa: S604 - 显式 shell 取值，测试不启动真实 shell
        session_id=_SESSION_ID, cwd=str(tmp_path), shell="auto"
    )
    worker = workers[-1]
    worker.screen(["$ "], cursor=(0, 2))
    worker.prompt(cwd=str(tmp_path))
    return runtime.terminal_session_id, worker


def _run(worker: Any, cwd: Path, screen: list[str], command: str, output: list[str]) -> list[str]:
    """用户在提示符上跑了一条命令：回车后命令行上屏、集成报告开始（此时光标已在输出起点）、输出上屏、
    返回、回到提示符。返回新的屏幕行。"""
    screen = [*screen[:-1], f"$ {command}", ""]
    worker.screen(screen, cursor=(len(screen) - 1, 0))
    worker.shell("command_started", command=command)
    screen = [*screen[:-1], *output]
    worker.screen(screen, cursor=(len(screen), 0))
    worker.shell("command_returned", result={"code": 0})
    screen = [*screen, "$ "]
    worker.screen(screen, cursor=(len(screen) - 1, 2))
    worker.prompt(cwd=str(cwd))
    return screen


_FILE = ["def main():", "    print('hi')", "", "if __name__ == '__main__':", "    main()"]


def test_user_terminal_cat_output_counts_as_a_whole_read(tool_service, tmp_path: Path) -> None:
    service, workers = tool_service
    source = tmp_path / "main.py"
    source.write_text("\n".join(_FILE) + "\n", encoding="utf-8")
    terminal_id, worker = _start_session(service, workers, tmp_path)

    screen = _run(worker, tmp_path, ["$ "], "cat main.py", _FILE)
    # 后来的命令不挡住更早命令的输出：同一画面里两条命令都是候选。
    _run(worker, tmp_path, screen, "echo done", ["done"])

    [read] = _reads(_read(tmp_path, terminal_id))
    assert read.path == str(source) and read.whole and read.total_lines == len(_FILE)


def test_tiny_file_needs_its_own_complete_output_not_a_coincident_screen_line(
    tool_service, tmp_path: Path
) -> None:
    """提示符、命令行与别的命令的输出不在任何命令的输出段里：一行的文件恰好等于它们也不算读过；
    某条命令完整的输出恰好就是这个小文件（``cat VERSION``）才算。"""
    service, workers = tool_service
    (tmp_path / "echo.txt").write_text("$ wc -l echo.txt\n", encoding="utf-8")
    version = tmp_path / "VERSION"
    version.write_text("1.2.3\n", encoding="utf-8")
    terminal_id, worker = _start_session(service, workers, tmp_path)

    screen = _run(worker, tmp_path, ["$ "], "wc -l echo.txt", ["1 echo.txt"])
    assert _reads(_read(tmp_path, terminal_id)) == ()

    _run(worker, tmp_path, screen, "cat VERSION", ["1.2.3"])
    [read] = _reads(_read(tmp_path, terminal_id))
    assert read.path == str(version) and read.whole


def test_unchanged_read_carries_no_new_facts(tool_service, tmp_path: Path) -> None:
    service, workers = tool_service
    (tmp_path / "main.py").write_text("\n".join(_FILE) + "\n", encoding="utf-8")
    terminal_id, worker = _start_session(service, workers, tmp_path)
    _run(worker, tmp_path, ["$ "], "cat main.py", _FILE)

    assert _reads(_read(tmp_path, terminal_id))
    again = _read(tmp_path, terminal_id)
    assert "no change since your last read" in (again.content or "")
    assert again.facts is None


def test_search_results_are_not_read_evidence(tool_service, tmp_path: Path) -> None:
    service, workers = tool_service
    (tmp_path / "main.py").write_text("\n".join(_FILE) + "\n", encoding="utf-8")
    terminal_id, worker = _start_session(service, workers, tmp_path)
    _run(worker, tmp_path, ["$ "], "cat main.py", _FILE)

    # 命中行按行号跳着排，画面上相邻不代表文件里相邻。
    found = _read(tmp_path, terminal_id, pattern=".")
    assert "def main():" in (found.content or "")
    assert found.facts is None


def test_full_screen_view_is_attributed_to_the_executing_command(
    tool_service, tmp_path: Path
) -> None:
    service, workers = tool_service
    source = tmp_path / "notes.txt"
    lines = ["alpha", "beta", "gamma", "delta"]
    source.write_text("\n".join(lines) + "\n", encoding="utf-8")
    terminal_id, worker = _start_session(service, workers, tmp_path)

    worker.shell("command_started", command="less notes.txt")
    worker.screen([*lines, ":"], cursor=(4, 1), alternate=True)

    observation = _read(tmp_path, terminal_id)
    assert "s1│alpha" in (observation.content or "")
    [read] = _reads(observation)
    assert read.path == str(source) and read.whole


def test_running_command_partial_output_counts_as_a_partial_read(
    tool_service, tmp_path: Path
) -> None:
    source = tmp_path / "data.txt"
    lines = [f"row {index}" for index in range(1, 11)]
    source.write_text("\n".join(lines) + "\n", encoding="utf-8")
    running = running_commands.start(
        session_id=_SESSION_ID,
        command_id="call-run",
        command="cat data.txt; sleep 30",
        shell_kind="sh",
        cwd=str(tmp_path),
    )
    running.feed(lines[:4], "")

    [read] = _reads(_read(tmp_path, "call-run"))
    assert read.path == str(source) and not read.whole and read.lines == ((1, 4),)


def test_line_clipped_by_the_renderer_does_not_count(tool_service, tmp_path: Path) -> None:
    source = tmp_path / "wide.txt"
    long_line = "x" * (Constant.Terminal.OBSERVATION_LINE_MAX_CHARS + 50)
    lines = ["one", "two", "three", long_line, "five", "six", "seven"]
    source.write_text("\n".join(lines) + "\n", encoding="utf-8")
    running = running_commands.start(
        session_id=_SESSION_ID,
        command_id="call-wide",
        command="cat wide.txt",
        shell_kind="sh",
        cwd=str(tmp_path),
    )
    running.feed(lines, "")

    observation = _read(tmp_path, "call-wide")
    assert "(+50 chars)" in (observation.content or "")
    [read] = _reads(observation)
    # 被裁的那一行模型没看全：只认它两侧的段，不算整读。
    assert not read.whole and read.lines == ((1, 3), (5, 7))


def test_write_observation_carries_read_facts_of_the_shown_output(
    tool_service, tmp_path: Path
) -> None:
    service, workers = tool_service
    source = tmp_path / "main.py"
    source.write_text("\n".join(_FILE) + "\n", encoding="utf-8")
    terminal_id, worker = _start_session(service, workers, tmp_path)
    _run(worker, tmp_path, ["$ "], "cat main.py", _FILE)

    filled = TerminalWriteTool().execute(
        terminal_id=terminal_id, command="python main.py", execution_context=_context(tmp_path)
    )

    [read] = _reads(filled)
    assert read.path == str(source) and read.whole
