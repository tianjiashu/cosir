"""``CommandOutput``：一条命令输出的唯一收集点（卡片窗口、模型头尾、运行中读取、日志落盘）。"""

from __future__ import annotations

from pathlib import Path
from typing import Any

import pytest

from app.common.config.constant import Constant
from app.common.path.system_cosir import session_scratch_dir
from app.core.tool.execute import full_output_file as full_output_file_module
from app.core.tool.execute.full_output_file import FullOutputFile
from app.tools.terminal_runtime.command.command_output import CommandOutput
from app.tools.terminal_runtime.command.execution_result import ExecutionResult
from app.tools.tool_handler.terminal.command_conclusion import CommandConclusion

SESSION_ID = 7


def _output(tmp_path: Path, budget: int | None = None, **hooks: Any) -> CommandOutput:
    return CommandOutput(
        session_id=SESSION_ID,
        model_budget_chars=(
            CommandConclusion.output_budget(Constant.Tools.MAX_OUTPUT_CHARS) if budget is None else budget
        ),
        **hooks,
    )


def test_short_output_keeps_raw_display_and_normalized_model_text(tmp_path: Path) -> None:
    raw = "\x1b[31mhello\x1b[0m\nworld\n"
    output = _output(tmp_path)

    output.feed(raw.encode())
    output.finish()

    summary = output.summary()
    assert summary.display == raw
    assert summary.model_head == "hello\nworld\n"
    assert summary.overflowed is False
    assert summary.full_output_path == ""
    assert summary.full_output_error == ""
    assert summary.display_omitted_lines == 0
    assert not (session_scratch_dir(SESSION_ID) / "tool-outputs").exists()


def test_over_budget_writes_the_normalized_full_text_to_a_log(tmp_path: Path) -> None:
    raw = "a\n" * 100
    output = _output(tmp_path, budget=50)

    output.feed(raw.encode())
    output.finish()

    summary = output.summary()
    assert summary.overflowed is True
    assert summary.model_total_chars == len(raw)
    assert summary.model_total_lines == 100
    assert summary.model_head == raw[:50]
    assert raw.endswith(summary.model_tail) and 0 < len(summary.model_tail) <= 50
    # 全文归产生它的会话：写进会话临时目录，不进工作区。
    assert Path(summary.full_output_path).parent == session_scratch_dir(SESSION_ID) / "tool-outputs"
    assert Path(summary.full_output_path).read_text(encoding="utf-8") == raw
    assert summary.full_output_location == f"full output: {summary.full_output_path}"


def test_output_just_over_the_budget_keeps_its_ending_for_the_model(tmp_path: Path) -> None:
    """溢出恰好发生在最后一行时，模型正文仍带结尾汇总。

    回归：tail 曾在溢出那一刻才开始攒，刚过预算就结束的输出只剩最后一行，测试汇总这类结尾全丢。
    """
    ending = [
        "=== 3 failed, 897 passed ===",
        "FAILED test_a",
        "exit summary: see the failures listed above",
    ]
    lines: list[str] = []
    budget = CommandConclusion.output_budget(Constant.Tools.MAX_OUTPUT_CHARS)
    while len("".join(f"{line}\n" for line in [*lines, *ending])) <= budget:
        lines.append(f"test_case_{len(lines):05d} PASSED")
    raw = "".join(f"{line}\n" for line in [*lines, *ending])
    output = _output(tmp_path)

    output.feed(raw.encode())
    output.finish()

    summary = output.summary()
    assert summary.overflowed is True
    assert raw.endswith(summary.model_tail)
    assert len(summary.model_tail) > budget // 2
    content = CommandConclusion.of_execution(
        ExecutionResult(end="exited", exit_code=1),
        summary,
        (),
        {},
        budget_chars=Constant.Tools.MAX_OUTPUT_CHARS,
    ).to_observation().content
    assert "=== 3 failed, 897 passed ===" in content
    assert len(content) <= Constant.Tools.MAX_OUTPUT_CHARS


def test_card_display_is_trimmed_to_the_recent_window(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setattr(Constant.Terminal, "DISPLAY_OUTPUT_WINDOW_CHARS", 20)
    raw = "line\n" * 20
    output = _output(tmp_path)

    output.feed(raw.encode())
    output.finish()

    summary = output.summary()
    assert summary.display == "line\n" * 3
    assert len(summary.display) <= 25
    assert summary.display_omitted_lines == 17


def test_hooks_receive_raw_chunks_and_normalized_lines(tmp_path: Path) -> None:
    emitted: list[str] = []
    line_batches: list[tuple[list[str], str]] = []
    output = _output(
        tmp_path,
        on_text=emitted.append,
        on_lines=lambda lines, pending: line_batches.append((lines, pending)),
    )

    for chunk in [b"a\nb", b"\nc", b"\n"]:
        output.feed(chunk)
    output.finish()

    assert "".join(emitted) == "a\nb\nc\n"
    joined = "".join(line + "\n" for lines, _ in line_batches for line in lines)
    assert joined == output.summary().model_head
    assert line_batches[-1][1] == ""


def test_finish_is_idempotent_and_late_chunks_are_discarded(tmp_path: Path) -> None:
    emitted: list[str] = []
    output = _output(tmp_path, on_text=emitted.append)
    output.feed(b"starting now\n")
    output.finish()
    output.feed(b"finished\n")
    output.finish()

    assert emitted == ["starting now\n"]
    assert output.summary().display == "starting now\n"


def test_summary_before_finish_is_a_defect(tmp_path: Path) -> None:
    output = _output(tmp_path)
    with pytest.raises(RuntimeError):
        output.summary()


def test_log_write_failure_does_not_break_collection(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    def failing_open(*_args: Any, **_kwargs: Any) -> Any:
        raise OSError("disk full")

    monkeypatch.setattr(full_output_file_module, "open", failing_open, raising=False)
    raw = "a\n" * 100
    output = _output(tmp_path, budget=50)

    output.feed(raw.encode())
    output.finish()

    summary = output.summary()
    assert summary.overflowed is True
    assert summary.full_output_path == ""
    assert "disk full" in summary.full_output_error
    assert summary.full_output_location == FullOutputFile.UNAVAILABLE
    assert summary.model_head == raw[:50]
    assert raw.endswith(summary.model_tail)


def test_multibyte_characters_split_across_chunks_decode_correctly(tmp_path: Path) -> None:
    output = _output(tmp_path)
    output.feed(b"hello \xe4")
    output.feed(b"\xbd\xa0")
    output.finish()

    summary = output.summary()
    assert summary.display == "hello 你"
    assert summary.model_head == "hello 你\n"


def test_the_full_output_file_stops_at_its_cap(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    """后台命令可能挂一小时、产出 GB 级输出：全文文件写满上限就停，文件末尾与给模型的提示都说明只存了开头。"""
    monkeypatch.setattr(Constant.Tools, "FULL_OUTPUT_MAX_BYTES", 1024 * 1024)
    line = "0123456789abcdef" * 8 + "\n"
    output = _output(tmp_path, budget=50)

    for _ in range(16_000):  # 约 2 MB
        output.feed(line.encode())
    output.finish()

    summary = output.summary()
    saved = Path(summary.full_output_path).read_bytes()
    note = b"\n[cosir: output beyond 1048576 bytes was not saved]\n"
    assert saved.endswith(note) and len(saved) == 1024 * 1024 + len(note)
    assert summary.full_output_location == f"first 1 MiB of the full output: {summary.full_output_path}"
    assert summary.model_total_chars == 16_000 * len(line)
    assert summary.model_tail.endswith(line)
