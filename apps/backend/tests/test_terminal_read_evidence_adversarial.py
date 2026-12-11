"""终端输出认已读的对抗测试：按「宁漏勿错」找反例，只认真实入口上的行为。

被测规则（需求方给出的不变量，不按实现的 docstring 判）：

- D1：不是这条命令自己打印的文字（结局标记、截断说明、提示、提示符、命令行、别的命令的输出）不能当作
  文件内容；少于 3 行的文件只在某条命令完整、未截断的输出恰好就是整个文件时算读过，部分 / 截断 / 超时 /
  被停 / 仍在运行的输出都不算。
- D2：一次调用的比对开销有上限，高度重复的文件或输出不能拖到秒级。
- D3：``read_file``、``search_content`` 与终端比对的行号、总行数一致。
- 旧不变量：只有看到每一行才算整读；重复 / 有歧义的块不认；含控制字符的行不算；从不抛异常。

真实入口：``ExecuteTerminalTool``（经 Terminal Worker 真跑命令、前台结论与后台回投）、
``TerminalReadTool``（假 worker 注入已渲染画面与 shell 集成事件）、``ReadFileTool`` / ``search_content``。
确认的违规用 ``xfail(strict=True)`` 写正确预期。
"""

from __future__ import annotations

import time
import uuid
from concurrent.futures import ThreadPoolExecutor
from dataclasses import replace
from pathlib import Path
from typing import Any

import pytest

from app.common.config.constant import Constant
from app.core.tool.schemas import ToolExecutionContext
from app.core.workflow.cancel.stop_cause import StopCause
from app.models.message_context.message_metadata.tool_message_metadata import ToolResultFacts
from app.service import depends
from app.tools.file_system.facts.file_facts import FileFacts
from app.tools.file_system.facts.file_read import FileRead
from app.tools.file_system.reads_in_output import OutputSegment, ReadsInOutput
from app.tools.tool_handler.file.read_file import ReadFileTool
from app.tools.tool_handler.file.search.content_engine import search_content
from app.tools.tool_handler.file.search.scope import SearchScope
from app.tools.tool_handler.file.write_file import WriteFileTool
from app.tools.tool_handler.terminal.command_results import command_results
from app.tools.tool_handler.terminal.execute_terminal import ExecuteTerminalTool
from app.tools.tool_handler.terminal.terminal_read import TerminalReadTool
from tests.command_job_fakes import patch_enqueue
from tests.file_knowledge_support import seen
from tests.platform_marks import skip_on
from tests.terminal_test_support import ReadyWorker, make_service, requires_terminal_worker

_SESSION_ID = 47

_posix = skip_on("win32", reason="uses POSIX cat/seq/sleep/tail")


def real_worker(func: Any) -> Any:
    """真跑命令的用例：POSIX 命令 + 已构建的 Terminal Worker。"""
    return _posix(requires_terminal_worker(func))


# ---------------------------------------------------------------------------- 共用


def _context(tmp_path: Path, tool_call_id: str | None = None) -> ToolExecutionContext:
    return ToolExecutionContext(
        step_id="step-1",
        session_id=_SESSION_ID,
        workspace_id=1,
        workspace_root=tmp_path,
        run_id=1,
        turn=1,
        tool_call_id=tool_call_id or f"call-{uuid.uuid4().hex}",
        read_terminal_mode=lambda: "full_access",
    )


def _reads_of(facts: ToolResultFacts | None) -> dict[str, FileRead]:
    if facts is None or facts.file_facts is None:
        return {}
    return {read.path: read for read in FileFacts.of_payload(facts.file_facts).reads}


def _path(tmp_path: Path, name: str) -> str:
    return str((tmp_path / name).resolve())


def _wait_for(predicate: Any, timeout: float = 10.0) -> None:
    deadline = time.monotonic() + timeout
    while not predicate():
        assert time.monotonic() < deadline, "condition not met in time"
        time.sleep(0.02)


@pytest.fixture
def delivered(monkeypatch: pytest.MonkeyPatch) -> Any:
    calls: list[Any] = []

    def deliver(session_id: int, tool_call_id: str, conclusion: Any) -> None:
        calls.append((tool_call_id, conclusion))

    patch_enqueue(monkeypatch, deliver)
    yield calls
    command_results.drop_session(_SESSION_ID)


_LONG = ["alpha", "beta", "1.2.3", "gamma", "delta", "epsilon"]


# ---------------------------------------------------------------------------- D1：一次性命令（前台）


@real_worker
def test_tiny_file_equal_to_one_line_of_another_files_output_is_not_read(tmp_path: Path) -> None:
    """``VERSION`` 恰好等于另一个文件输出里的一行；它出现在命令里，但输出不是它的完整输出。"""
    (tmp_path / "long.txt").write_text("\n".join(_LONG) + "\n", encoding="utf-8")
    (tmp_path / "VERSION").write_text("1.2.3\n", encoding="utf-8")
    context = _context(tmp_path)

    shown = ExecuteTerminalTool().execute(
        command="cat long.txt; test -f VERSION", execution_context=context
    )
    reads = _reads_of(shown.facts)
    assert _path(tmp_path, "VERSION") not in reads
    assert reads[_path(tmp_path, "long.txt")].whole
    assert WriteFileTool().execute("VERSION", "9\n", seen(context, shown)).status == "error"


@real_worker
def test_tiny_files_inside_a_combined_output_are_not_read(tmp_path: Path) -> None:
    """``cat a; cat b`` 一条命令的输出是两个文件拼起来的：其中任何一个小文件都只是输出的一部分。"""
    (tmp_path / "a.txt").write_text("first\n", encoding="utf-8")
    (tmp_path / "b.txt").write_text("second\nthird\n", encoding="utf-8")
    context = _context(tmp_path)

    shown = ExecuteTerminalTool().execute(command="cat a.txt; cat b.txt", execution_context=context)
    assert shown.status == "success" and "second" in shown.content
    assert _reads_of(shown.facts) == {}


@real_worker
def test_tiny_file_printed_by_a_timed_out_command_is_not_read(tmp_path: Path) -> None:
    (tmp_path / "VERSION").write_text("1.2.3\n", encoding="utf-8")
    context = _context(tmp_path)

    shown = ExecuteTerminalTool().execute(
        command="cat VERSION; sleep 10", timeout=0.5, execution_context=context
    )
    assert shown.status == "error" and "1.2.3" in shown.content
    assert _reads_of(shown.facts) == {}
    assert WriteFileTool().execute("VERSION", "9\n", seen(context, shown)).status == "error"


@real_worker
def test_tiny_file_printed_by_a_stopped_command_is_not_read(tmp_path: Path) -> None:
    (tmp_path / "VERSION").write_text("1.2.3\n", encoding="utf-8")
    marker = tmp_path / "ready"
    call_id = "call-stop-tiny"
    with ThreadPoolExecutor(max_workers=1) as executor:
        future = executor.submit(
            ExecuteTerminalTool().execute,
            command=f"cat VERSION; touch '{marker}'; sleep 10",
            execution_context=_context(tmp_path, call_id),
        )
        _wait_for(marker.exists)
        assert command_results.request_cancel(_SESSION_ID, call_id, StopCause.USER_STOPPED_CALL)
        shown = future.result(timeout=10)
    assert shown.status == "cancelled" and "1.2.3" in (shown.content or "")
    assert _reads_of(shown.facts) == {}


@real_worker
@pytest.mark.parametrize(
    "command", ["cat VERSION; seq 1 3000", "seq 1 3000; cat VERSION"], ids=["head", "tail"]
)
def test_tiny_file_inside_an_overflowed_output_is_not_read(tmp_path: Path, command: str) -> None:
    """输出溢出后只剩「头 + 截断说明 + 尾」：小文件就算恰好在头或尾里，也不是完整输出。"""
    (tmp_path / "VERSION").write_text("1.2.3\n", encoding="utf-8")
    context = replace(_context(tmp_path), output_budget_chars=Constant.Tools.MIN_OUTPUT_CHARS)

    shown = ExecuteTerminalTool().execute(command=command, execution_context=context)
    assert "[output truncated:" in shown.content and "1.2.3" in shown.content
    assert _path(tmp_path, "VERSION") not in _reads_of(shown.facts)


@real_worker
def test_tiny_file_printed_alone_and_complete_is_read(tmp_path: Path) -> None:
    """正向对照：完整、未截断的输出恰好就是整个小文件（含两行与只有一个空行的文件）。"""
    (tmp_path / "VERSION").write_text("1.2.3\n", encoding="utf-8")
    (tmp_path / "two.txt").write_text("one\ntwo\n", encoding="utf-8")
    context = _context(tmp_path)
    for name in ("VERSION", "two.txt"):
        shown = ExecuteTerminalTool().execute(command=f"cat {name}", execution_context=context)
        read = _reads_of(shown.facts)[_path(tmp_path, name)]
        assert read.whole


@real_worker
def test_file_printed_twice_in_one_output_is_ambiguous(tmp_path: Path) -> None:
    """``cat f f``：同一段文件在输出里出现两次，说不清看到的是哪一份，宁可不认（文件也在命令里）。"""
    (tmp_path / "f.txt").write_text("a\nb\nc\nd\n", encoding="utf-8")
    context = _context(tmp_path)

    shown = ExecuteTerminalTool().execute(command="cat f.txt f.txt", execution_context=context)
    assert _reads_of(shown.facts) == {}
    assert WriteFileTool().execute("f.txt", "x\n", seen(context, shown)).status == "error"


@real_worker
def test_control_character_line_breaks_a_whole_read(tmp_path: Path) -> None:
    """含退格的文件行在输出里被改写：模型没看到原文，这一行不算，整读也就不成立。"""
    (tmp_path / "f.txt").write_text("one\ntwo\nthr\bee\nfour\nfive\nsix\n", encoding="utf-8")
    context = _context(tmp_path)

    shown = ExecuteTerminalTool().execute(command="cat f.txt", execution_context=context)
    read = _reads_of(shown.facts)[_path(tmp_path, "f.txt")]
    assert not read.whole and read.lines == ((4, 6),)


def _output_lines(content: str) -> list[str]:
    """前台正文去掉首行结局标记后的输出行（正文里的输出部分逐字不变）。"""
    marker, _, output = content.partition("\n")
    assert marker.startswith("[exit_code=0]"), content[:200]
    return output.removesuffix("\n").split("\n")


@real_worker
def test_truncation_note_blank_lines_never_extend_a_read_into_the_omitted_middle(
    tmp_path: Path,
) -> None:
    """代码文件常有空行。溢出时头尾之间的说明块自带空行：它们不是命令输出，不能把读取延伸进省略区。

    每行内容后跟几行空行：切口落在空行组中间时，头部末尾 / 尾部开头只带上了一部分真实空行，说明块插进来
    的空行就补齐成文件里那一组空行，读取延伸到模型没看到的行。行宽与全文路径长度会挪动切口，所以换几种
    行宽各跑一次。
    """
    context = replace(_context(tmp_path), output_budget_chars=Constant.Tools.MIN_OUTPUT_CHARS)
    over_claims: dict[int, list[int]] = {}
    for width in range(1, 9):
        rows: list[str] = []
        for index in range(1, 251):
            rows += [f"row {index:04d}" + "x" * width, "", "", ""]
        name = f"spaced{width}.txt"
        (tmp_path / name).write_text("\n".join(rows) + "\n", encoding="utf-8")

        shown = ExecuteTerminalTool().execute(command=f"cat {name}", execution_context=context)
        lines = _output_lines(shown.content)
        note = next(i for i, line in enumerate(lines) if "[output truncated:" in line)
        # 头部以换行结尾，说明块是「\\n\\n说明\\n\\n」：说明前两行、后一行是插进来的空行。
        assert lines[note - 2] == lines[note - 1] == lines[note + 1] == ""
        head, tail = lines[: note - 2], lines[note + 2 :]
        total = len(rows)
        seen_lines = set(range(1, len(head) + 1)) | set(range(total - len(tail) + 1, total + 1))

        read = _reads_of(shown.facts)[_path(tmp_path, name)]
        claimed = {n for first, last in read.lines for n in range(first, last + 1)}
        assert claimed and not read.whole
        if not claimed <= seen_lines:
            over_claims[width] = sorted(claimed - seen_lines)
    assert over_claims == {}


# ---------------------------------------------------------------------------- D1：后台回投


@real_worker
def test_background_timed_out_tiny_file_is_not_read(tmp_path: Path, delivered: Any) -> None:
    (tmp_path / "VERSION").write_text("1.2.3\n", encoding="utf-8")
    ExecuteTerminalTool().execute(
        command="cat VERSION; sleep 10",
        timeout=0.5,
        background=True,
        execution_context=_context(tmp_path, "call-bg-timeout"),
    )
    _wait_for(lambda: len(delivered) == 1)
    body = delivered[0][1].to_background_result("call-bg-timeout")
    assert "1.2.3" in body.tool_result
    assert body.facts is None


@real_worker
def test_background_escaped_tiny_file_is_not_read_but_foreground_is(
    tmp_path: Path, delivered: Any
) -> None:
    """一行的 ``<user_input>`` 文件：前台原样显示算读全；后台消息里被转义成 ``&lt;user_input>``，模型看到的
    已不是原文，不算。"""
    (tmp_path / "tag.txt").write_text("<user_input>\n", encoding="utf-8")
    foreground = ExecuteTerminalTool().execute(
        command="cat tag.txt", execution_context=_context(tmp_path)
    )
    assert _reads_of(foreground.facts)[_path(tmp_path, "tag.txt")].whole

    ExecuteTerminalTool().execute(
        command="cat tag.txt", background=True, execution_context=_context(tmp_path, "call-tag")
    )
    _wait_for(lambda: len(delivered) == 1)
    body = delivered[0][1].to_background_result("call-tag")
    assert "&lt;user_input>" in body.render()[0]["content"]
    assert body.facts is None


@real_worker
def test_background_overflowed_tiny_file_is_not_read(tmp_path: Path, delivered: Any) -> None:
    (tmp_path / "VERSION").write_text("1.2.3\n", encoding="utf-8")
    ExecuteTerminalTool().execute(
        command="seq 1 3000; cat VERSION",
        background=True,
        execution_context=replace(
            _context(tmp_path, "call-bg-big"), output_budget_chars=Constant.Tools.MIN_OUTPUT_CHARS
        ),
    )
    _wait_for(lambda: len(delivered) == 1)
    body = delivered[0][1].to_background_result("call-bg-big")
    assert "[output truncated:" in body.tool_result and "1.2.3" in body.tool_result
    assert _path(tmp_path, "VERSION") not in _reads_of(body.facts)


# ---------------------------------------------------------------------------- D2：比对开销


_LOG_LINE = "2026-01-01 INFO request handled path=/api/v1/items status=200 latency=12ms"


@real_worker
def test_eight_large_repetitive_logs_do_not_stall_the_tool_result(tmp_path: Path) -> None:
    line = _LOG_LINE + "\n"
    body = line * (4_900_000 // len(line))
    names = [f"app{index}.log" for index in range(8)]
    for name in names:
        (tmp_path / name).write_text(body, encoding="utf-8")
    context = _context(tmp_path)

    started = time.monotonic()
    shown = ExecuteTerminalTool().execute(
        command="tail -q -n 3 " + " ".join(names), execution_context=context
    )
    elapsed = time.monotonic() - started
    assert shown.status == "success"
    assert elapsed < 1.0, f"execute_terminal took {elapsed:.2f}s"


def test_repetitive_output_against_eight_repetitive_candidates_stays_bounded(
    tmp_path: Path,
) -> None:
    """输出与文件都高度重复（每行在文件里出现上千次）：相等对远超预算，应整体放弃而不是逐个算到底。"""
    names = [f"r{index}.log" for index in range(8)]
    for name in names:
        (tmp_path / name).write_text((_LOG_LINE + "\n") * 2_000, encoding="utf-8")
    segment = OutputSegment(
        lines=(_LOG_LINE,) * 2_000, complete=True, words=tuple(names), cwd=tmp_path
    )
    started = time.monotonic()
    reads = ReadsInOutput.find([segment, segment], workspace_root=tmp_path)
    assert time.monotonic() - started < 1.0
    # 每个候选的相等对 = 4e6 > 预算：一个也不认（宁漏）。
    assert reads == ()


def test_budget_is_shared_across_segments_and_candidates(tmp_path: Path) -> None:
    """预算由所有段、所有候选共用：每个候选单独都在预算内，合起来超出的部分放弃。"""
    names = [f"s{index}.txt" for index in range(8)]
    for name in names:
        (tmp_path / name).write_text("x\n" * 600, encoding="utf-8")
    # 每个候选 600×600 = 3.6e5 对；8 个合计 2.88e6，超出 1e6 的预算，至多认出两个。
    segment = OutputSegment(lines=("x",) * 600, complete=True, words=tuple(names), cwd=tmp_path)
    started = time.monotonic()
    reads = ReadsInOutput.find([segment], workspace_root=tmp_path)
    assert time.monotonic() - started < 2.0
    assert len(reads) <= ReadsInOutput.max_comparisons // (600 * 600)


# ---------------------------------------------------------------------------- 终端观察（假 worker）


@pytest.fixture
def tool_service(monkeypatch: pytest.MonkeyPatch) -> Any:
    service, workers = make_service(monkeypatch, worker_type=ReadyWorker)
    monkeypatch.setattr(depends, "get_terminal_session_service", lambda: service)
    monkeypatch.setattr(
        "app.tools.tool_handler.terminal.terminal_read.call_stop_cause",
        lambda session_id, tool_call_id: None,
    )
    yield service, workers
    service.shutdown()


def _read(tmp_path: Path, terminal_id: str, **kwargs: Any) -> dict[str, FileRead]:
    observation = TerminalReadTool().execute(
        terminal_id=terminal_id, execution_context=_context(tmp_path), **kwargs
    )
    assert observation.status == "success", observation.content
    return _reads_of(observation.facts)


def _session(service: Any, workers: Any, tmp_path: Path, *, shell: str = "auto") -> tuple[str, Any]:
    runtime = service.start(session_id=_SESSION_ID, cwd=str(tmp_path), shell=shell)
    worker = workers[-1]
    worker.screen(["$ "], cursor=(0, 2))
    worker.prompt(cwd=str(tmp_path))
    return runtime.terminal_session_id, worker


def _start(worker: Any, screen: list[str], command: str) -> list[str]:
    """用户回车：命令行上屏，集成报告开始时光标已在输出起点。"""
    screen = [*screen[:-1], f"$ {command}", ""]
    worker.screen(screen, cursor=(len(screen) - 1, 0))
    worker.shell("command_started", command=command)
    return screen


def _print(worker: Any, screen: list[str], output: list[str]) -> list[str]:
    screen = [*screen[:-1], *output, ""]
    worker.screen(screen, cursor=(len(screen) - 1, 0))
    return screen


def _return(worker: Any, cwd: Path, screen: list[str]) -> list[str]:
    worker.shell("command_returned", result={"code": 0})
    screen = [*screen[:-1], "$ "]
    worker.screen(screen, cursor=(len(screen) - 1, 2))
    worker.prompt(cwd=str(cwd))
    return screen


def test_terminal_tiny_file_partially_in_view_is_not_read(tool_service: Any, tmp_path: Path) -> None:
    """``cat two.txt`` 完整返回，但这次读取的视图（start_line/limit）只看到其中一行：不算读全。"""
    service, workers = tool_service
    (tmp_path / "two.txt").write_text("one\ntwo\n", encoding="utf-8")
    terminal_id, worker = _session(service, workers, tmp_path)
    screen = _start(worker, ["$ "], "cat two.txt")
    screen = _print(worker, screen, ["one", "two"])
    _return(worker, tmp_path, screen)

    # 逻辑行：1 是「$ cat two.txt」，2-3 是输出。
    assert _read(tmp_path, terminal_id, start_line=2, limit=1) == {}
    assert _read(tmp_path, terminal_id, start_line=3, limit=1) == {}
    whole = _read(tmp_path, terminal_id, start_line=1, limit=10)
    assert whole[_path(tmp_path, "two.txt")].whole


def test_terminal_tiny_file_printed_by_a_still_running_command_is_not_read(
    tool_service: Any, tmp_path: Path
) -> None:
    service, workers = tool_service
    (tmp_path / "VERSION").write_text("1.2.3\n", encoding="utf-8")
    terminal_id, worker = _session(service, workers, tmp_path)
    screen = _start(worker, ["$ "], "cat VERSION; sleep 100")
    _print(worker, screen, ["1.2.3"])

    assert _read(tmp_path, terminal_id) == {}


def test_terminal_tiny_file_of_a_command_ended_without_result_is_not_read(
    tool_service: Any, tmp_path: Path
) -> None:
    """提示符回来了却没收到返回事件（``ended``）：不知道输出是否完整，小文件不算。"""
    service, workers = tool_service
    (tmp_path / "VERSION").write_text("1.2.3\n", encoding="utf-8")
    terminal_id, worker = _session(service, workers, tmp_path)
    screen = _start(worker, ["$ "], "cat VERSION")
    screen = _print(worker, screen, ["1.2.3"])
    screen = [*screen[:-1], "$ "]
    worker.screen(screen, cursor=(len(screen) - 1, 2))
    worker.prompt(cwd=str(tmp_path))

    assert _read(tmp_path, terminal_id) == {}


def test_terminal_prompt_and_command_line_are_not_file_content(
    tool_service: Any, tmp_path: Path
) -> None:
    """一行的文件恰好等于命令行或提示符；命令本身没有输出。"""
    service, workers = tool_service
    (tmp_path / "cmd.txt").write_text("$ touch cmd.txt\n", encoding="utf-8")
    (tmp_path / "prompt.txt").write_text("$\n", encoding="utf-8")
    terminal_id, worker = _session(service, workers, tmp_path)
    screen = _start(worker, ["$ "], "touch cmd.txt prompt.txt")
    _return(worker, tmp_path, screen)

    assert _read(tmp_path, terminal_id) == {}


@pytest.mark.xfail(
    strict=True,
    reason=(
        "D1：PowerShell 在提示符打印之后才报告返回，输出末行一律取「光标行 - 1」"
        "（terminal_observation._end_line）；多行提示符的上一行（这里是空行）被算进命令输出，"
        "无输出的命令就把只含一个空行的文件记成整读"
    ),
)
def test_powershell_multi_line_prompt_is_not_command_output(
    tool_service: Any, tmp_path: Path
) -> None:
    service, workers = tool_service
    (tmp_path / "blank.txt").write_text("\n", encoding="utf-8")
    terminal_id, worker = _session(service, workers, tmp_path, shell="pwsh")  # noqa: S604
    command = "$null = Get-Content blank.txt"
    screen = [f"PS> {command}", ""]
    worker.screen(screen, cursor=(1, 0))
    worker.shell("command_started", command=command)
    # 提示符以空行开头（oh-my-posh / starship 的常见配置）；返回事件在提示符之后才到。
    screen = [f"PS> {command}", "", "PS> "]
    worker.screen(screen, cursor=(2, 4))
    worker.shell("command_returned", result={"success": True})
    worker.prompt(cwd=str(tmp_path))

    assert _read(tmp_path, terminal_id) == {}


# ---------------------------------------------------------------------------- D3：行号一致


def test_line_numbers_agree_across_read_file_search_and_terminal(tmp_path: Path) -> None:
    """BOM、``\\r\\n``、孤立 ``\\r`` 是行终止或被去掉，``\\u2028`` 不是换行：三处同一套行号与总行数。"""
    source = tmp_path / "mixed.txt"
    source.write_bytes("﻿h1\r\nh2\rh3\nh4 tail\nh5\n".encode())
    context = _context(tmp_path)

    read = ReadFileTool().execute("mixed.txt", context)
    [file_read] = _reads_of(read.facts).values()
    assert file_read.total_lines == 5 and file_read.lines == ((1, 5),)

    scope = SearchScope.from_path(tmp_path, source, session_id=_SESSION_ID, deadline=time.monotonic() + 5)
    page = search_content(scope, "h5|h4")
    assert [(m.line_number, m.total_lines) for m in page.matches] == [(4, 5), (5, 5)]
    assert page.matches[0].content == "h4 tail"

    segment = OutputSegment(
        lines=("h3", "h4 tail", "h5"), complete=True, words=("mixed.txt",), cwd=tmp_path
    )
    [terminal_read] = ReadsInOutput.find([segment], workspace_root=tmp_path)
    assert terminal_read.lines == ((3, 5),) and terminal_read.total_lines == 5
    whole = OutputSegment(
        lines=("h1", "h2", "h3", "h4 tail", "h5"), complete=True, words=("mixed.txt",), cwd=tmp_path
    )
    [terminal_whole] = ReadsInOutput.find([whole], workspace_root=tmp_path)
    assert terminal_whole.whole and terminal_whole.total_lines == 5


def test_search_checks_cancel_while_reading_not_only_while_matching(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """一个文件里第 N 行就该停：读取阶段逐行检查，不能先把整个文件读完再检查。"""
    source = tmp_path / "big.log"
    source.write_text("line\n" * 50_000, encoding="utf-8")
    scope = SearchScope.from_path(tmp_path, source, session_id=_SESSION_ID, deadline=time.monotonic() + 5)
    from app.tools.file_system import file_lines

    produced = 0
    original = file_lines.FileLines.iterate.__func__  # type: ignore[attr-defined]

    def counting(cls: Any, file: Any) -> Any:
        nonlocal produced
        for line in original(cls, file):
            produced += 1
            yield line

    monkeypatch.setattr(file_lines.FileLines, "iterate", classmethod(counting))
    checks = 0

    class Stop(Exception):
        pass

    def stop_early(self: SearchScope) -> None:
        nonlocal checks
        checks += 1
        if checks == 100:
            raise Stop

    monkeypatch.setattr(SearchScope, "check_cancel_and_timeout", stop_early)
    with pytest.raises(Stop):
        search_content(scope, "line")
    assert produced < 200


# ---------------------------------------------------------------------------- 从不抛异常


@pytest.mark.parametrize(
    "word",
    ["a\x00b", "\ud800x", "x" * 5000, "~no-such-user-zz/x", "/dev/zero", "\udcffq", ".", "..", ""],
)
def test_odd_command_words_never_raise(tmp_path: Path, word: str) -> None:
    segment = OutputSegment(lines=("a", "b", "c"), complete=True, words=(word,), cwd=tmp_path)
    assert ReadsInOutput.find([segment], workspace_root=tmp_path) == ()
