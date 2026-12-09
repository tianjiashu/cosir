"""真实 PTY 集成：zsh 与 bash（/bin/bash 3.2、Homebrew 5.x）的命令区间、条件等待、Agent 填入、
用户原始输入与 resize；Windows PowerShell / pwsh 只在 Windows 宿主运行。未安装的 shell 显式 skip。

Agent 对交互终端只能填入一行、不能执行：驱动 shell 的输入一律走用户原始字节（与终端 WS 同一路径）。
"""

from __future__ import annotations

import shutil
import subprocess
import time
from pathlib import Path
from typing import Any

import pytest
from terminal_test_support import (
    geometry,
    ignore_session_changes,
    session_entries,
    terminal_worker_path,
    user_enter,
    wait_for_integration,
    wait_until,
)

from app.common.config.constant import Constant
from app.common.host_platform import HostPlatform
from app.core.tool.schemas import ToolExecutionContext
from app.service import depends
from app.tools.file_system.reads_in_output import OutputSegment, ReadsInOutput
from app.tools.terminal_runtime.errors import TerminalPrefillRejectedError
from app.tools.terminal_runtime.observation.wait import TerminalWait
from app.tools.terminal_runtime.session.session_service import TerminalSessionService
from app.tools.tool_handler.terminal.terminal_write import TerminalWriteTool
from tests.platform_marks import cross_platform

pytestmark = cross_platform

_UNIX_SHELLS = ["zsh", "/bin/bash", "/opt/homebrew/bin/bash"]
_WINDOWS_SHELLS = ["powershell", "pwsh"]


def _available(shell: str) -> bool:
    return Path(shell).is_file() if shell.startswith("/") else shutil.which(shell) is not None


def _opens_bracketed_paste(executable: str) -> bool:
    """bash 5.1 起默认开启粘贴模式；macOS 自带的 bash 3.2 不支持。zsh 与 PSReadLine 都开。"""
    if "bash" not in Path(executable).name:
        return True
    version = subprocess.run(
        [executable, "-c", "echo $((BASH_VERSINFO[0] * 100 + BASH_VERSINFO[1]))"],
        capture_output=True,
        text=True,
        check=True,
    ).stdout
    return int(version) >= 501


@pytest.fixture(params=_WINDOWS_SHELLS if HostPlatform.native().windows else _UNIX_SHELLS)
def terminal(request: Any, tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> Any:
    shell = request.param
    if not _available(shell):
        pytest.skip(f"{shell} is not installed")
    if not terminal_worker_path().is_file():
        pytest.skip("terminal-worker must be built")
    # 用户配置可能很慢或吞掉集成，测试使用干净的 HOME。
    monkeypatch.setenv("HOME", str(tmp_path))
    monkeypatch.setenv("ZDOTDIR", str(tmp_path))
    service = TerminalSessionService(on_sessions_changed=ignore_session_changes)
    runtime = service.start(
        session_id=1, cwd=str(tmp_path), shell=shell,
    )
    wait_for_integration(runtime)
    try:
        yield _Terminal(service, runtime)
    finally:
        service.shutdown()


class _Terminal:
    def __init__(self, service: TerminalSessionService, runtime: Any) -> None:
        self.service = service
        self.runtime = runtime
        self.terminal_session_id: str = runtime.terminal_session_id

    def user_bytes(self, data: bytes) -> None:
        assert self.runtime.user_input(data) == "accepted"

    def user(self, text: str) -> None:
        user_enter(self.runtime, text)

    def prefill(self, command: str) -> Any:
        return self.runtime.prefill(
            command, run_id=1, tool_call_id="call-prefill", budget_chars=Constant.Tools.MAX_OUTPUT_CHARS
        )

    def read(self, **kwargs: Any) -> Any:
        return self.runtime.read(is_cancelled=lambda: False, budget_chars=Constant.Tools.MAX_OUTPUT_CHARS, **kwargs)

    def run_user(self, text: str, timeout: float = 10.0) -> Any:
        """用户敲一行并回车，等这条命令结束，返回尾部观察。"""
        before = self.runtime._observation.command_counter
        self.user(text)
        wait_until(
            lambda: (command := self.runtime._observation.latest_command) is not None
            and command.number > before
            and command.status != "executing",
            timeout=timeout,
        )
        return self.read(tail=400)


_WINDOWS = HostPlatform.native().windows


def test_integration_ready_and_command_output_range(terminal: _Terminal) -> None:
    """PowerShell 的集成只报成败（``$?``）、不报退出码，所以 Windows 上看 ``succeeded`` / ``failed``。"""
    assert "shell integration" not in terminal.runtime.snapshot().summary
    two_lines = "Write-Output alpha; Write-Output beta" if _WINDOWS else "printf 'alpha\\nbeta\\n'"
    result = terminal.run_user(two_lines)
    header = next(line for line in result.text.splitlines() if "output lines" in line)
    assert ("succeeded" if _WINDOWS else "exit 0") in header, result.text
    start, end = (int(n) for n in header.split("output lines ")[1].split(" ")[0].split("-"))
    ranged = terminal.read(start_line=start, limit=end - start + 1)
    assert [line.split("│", 1)[1] for line in ranged.text.splitlines()[-2:]] == ["alpha", "beta"]
    # 原生程序非零退出、不输出：PowerShell 的 $? 为假。
    failed = terminal.run_user("cmd /c exit 1" if _WINDOWS else "false")
    assert ("failed" if _WINDOWS else "exit 1") in failed.text and "no output" in failed.text, failed.text


def test_command_output_segment_is_exactly_what_the_command_printed(
    terminal: _Terminal, tmp_path: Path
) -> None:
    """真实 shell：观察按命令切出的输出段不含提示符与命令行，完整的 ``cat VERSION`` 让小文件认作读全。

    已读证据的「小文件只认完整输出」依赖这里：集成报告的命令开始行必须是输出起点。"""
    version = tmp_path / "VERSION"
    version.write_text("1.2.3\n", encoding="utf-8")
    result = terminal.run_user("cat VERSION")
    [shown] = [output for output in result.shown_outputs if output.command == "cat VERSION"]
    assert shown.lines == ("1.2.3",) and shown.complete, result.text
    segment = OutputSegment(lines=shown.lines, complete=True, words=("VERSION",), cwd=shown.cwd)
    [read] = ReadsInOutput.find([segment], workspace_root=tmp_path)
    assert read.whole and Path(read.path) == version.resolve()


def test_line_numbers_survive_scroll_and_clear(terminal: _Terminal) -> None:
    rows = "1..60 | ForEach-Object { 'row' + $_ }" if _WINDOWS else "for i in $(seq 1 60); do echo row$i; done"
    numbered = terminal.run_user(rows)
    row1 = next(line for line in numbered.text.splitlines() if line.endswith("│row1"))
    number = int(row1.split("│")[0])
    terminal.run_user("clear")
    again = terminal.read(start_line=number, limit=1)
    assert again.text.splitlines()[-1] == f"{number}│row1"


def test_long_wrapped_line_is_one_logical_line(terminal: _Terminal) -> None:
    text = "x" * 200
    result = terminal.run_user(f"echo {text}")
    assert any(line.endswith(f"│{text}") for line in result.text.splitlines()), result.text


def test_full_screen_app_screen_view_and_stable_line_numbers(terminal: _Terminal) -> None:
    if HostPlatform.native().windows or shutil.which("less") is None:
        pytest.skip("less is not available")
    terminal.run_user("echo before-less")
    marker = next(
        line for line in terminal.read(tail=10).text.splitlines() if line.endswith("│before-less")
    )
    number = int(marker.split("│")[0])
    terminal.user("seq 1 200 | less")
    # 等 less 的「:」提示行：它在整屏内容与滚屏之后才画出。不能等「1」——有的 less（如 Ubuntu 的
    # 590）进入全屏后不回左上角，从光标所在行往下写再滚屏，「1」出现时还不在第一行。
    opened = terminal.read(wait=TerminalWait(until="match", pattern="^:$", timeout_ms=5000))
    assert opened.wait_result["end_reason"] == "matched"
    assert opened.screen and "s1│1" in opened.text, opened.text
    # 24 行终端里 less 显示 23 行：用户下移 3 行后才会出现 26。
    terminal.user_bytes(b"jjj")
    reached = terminal.read(wait=TerminalWait(until="match", pattern="^26$", timeout_ms=5000))
    assert reached.wait_result["end_reason"] == "matched", reached.text
    # 「26」写在底行时最后一次滚屏还没发生（旧「:」也还在屏上，不能当完成信号）：等重绘停下再看。
    scrolled = terminal.read(wait=TerminalWait(until="output_quiet", quiet_ms=300))
    assert scrolled.screen and "s1│4" in scrolled.text, scrolled.text
    # 全屏期间行号不被屏幕行占用：进入前的输出仍在原行号上。
    assert terminal.read(start_line=number, limit=1).text.splitlines()[-1] == marker
    terminal.user_bytes(b"q")
    wait_until(lambda: terminal.runtime._observation.buffer.alternate is False)
    assert terminal.read(start_line=number, limit=1).text.splitlines()[-1] == marker


def test_prefill_fills_the_prompt_without_running_it(terminal: _Terminal) -> None:
    """填入只把命令写进行里：屏幕上出现文本，但没有出现命令输出；用户回车后才执行。"""
    # Windows 上验证的是 PSReadLine 经 ConPTY 收到括号粘贴：整段进编辑行、不执行、不弹多行粘贴确认。
    wait_until(lambda: terminal.runtime._observation.phase == "editing")
    if not _opens_bracketed_paste(terminal.runtime.spec.executable):
        # 不开粘贴模式的 shell 里，填入只能以按键送达、可能被用户的按键绑定执行，所以一律拒绝。
        with pytest.raises(TerminalPrefillRejectedError, match="bracketed paste off"):
            terminal.prefill("echo PREFILLED")
        return
    wait_until(lambda: terminal.runtime._observation.buffer.bracketed_paste)
    terminal.prefill("echo PREFILLED")
    time.sleep(1)
    shown = terminal.read(tail=40).text
    assert "echo PREFILLED" in shown, shown
    screen_text = [line.split("│", 1)[-1] for line in shown.splitlines() if "│" in line]
    assert "PREFILLED" not in screen_text, (
        "the filled command must not run before the user presses Enter: " + shown
    )
    terminal.user_bytes(b"\r")
    executed = terminal.read(
        wait=TerminalWait(until="match", pattern="^PREFILLED$", timeout_ms=5000)
    )
    assert executed.wait_result["end_reason"] == "matched", executed.text


def test_fresh_terminal_can_be_filled_once_it_reaches_its_first_prompt(
    terminal: _Terminal, tmp_path: Path
) -> None:
    """terminal_write 新开终端的路径：刚握手的 shell 还在跑启动脚本，等到第一个提示符再填；
    「待回车」投影进会话条目，用户回车执行后消失。"""
    fresh = terminal.service.start(
        session_id=1, cwd=str(tmp_path), shell=terminal.runtime.spec.executable
    )
    assert fresh.wait_for_prompt(15.0, lambda: False) == "settled"
    if not _opens_bracketed_paste(fresh.spec.executable):
        # 到了提示符、宽限期内粘贴模式也没开：不白等满总时限，准入给出原因。
        assert not fresh.accepts_prefill
        with pytest.raises(TerminalPrefillRejectedError, match="bracketed paste off"):
            fresh.prefill(
                "echo FRESH-FILLED",
                run_id=1,
                tool_call_id="call-fresh",
                budget_chars=Constant.Tools.MAX_OUTPUT_CHARS,
            )
        return
    assert fresh.accepts_prefill
    fresh.prefill(
        "echo FRESH-FILLED",
        run_id=1,
        tool_call_id="call-fresh",
        budget_chars=Constant.Tools.MAX_OUTPUT_CHARS,
    )
    entry = next(
        e for e in session_entries(terminal.service, 1)
        if e["terminalSessionId"] == fresh.terminal_session_id
    )
    assert entry["prefillPending"] is True
    assert fresh.user_input(b"\r") == "accepted"
    executed = fresh.read(
        wait=TerminalWait(until="match", pattern="^FRESH-FILLED$", timeout_ms=5000),
        is_cancelled=lambda: False,
        budget_chars=Constant.Tools.MAX_OUTPUT_CHARS,
    )
    assert executed.wait_result["end_reason"] == "matched", executed.text
    assert fresh.prefill_pending is False


def test_write_right_after_a_command_returns_reuses_the_terminal(
    terminal: _Terminal, tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """Agent 等用户的命令返回后马上填下一条：提示符标记已到、行编辑器还没开粘贴模式（zsh 尤甚）。
    terminal_write 等它开好、填进同一个终端，不为这段间隔另开终端。"""
    if not _opens_bracketed_paste(terminal.runtime.spec.executable):
        pytest.skip("this shell never accepts a prefill")
    monkeypatch.setattr(depends, "get_terminal_session_service", lambda: terminal.service)
    wait_until(lambda: terminal.runtime.accepts_prefill, timeout=10)
    terminal.user("sleep 0.3")
    wait_until(lambda: terminal.runtime._observation.phase == "executing", timeout=5)
    returned = terminal.read(wait=TerminalWait(until="command_returned", timeout_ms=10000))
    assert returned.wait_result["end_reason"] == "command_returned", returned.text

    filled = TerminalWriteTool().execute(
        terminal_id=None,
        command="echo NEXT",
        execution_context=ToolExecutionContext(
            step_id="s", session_id=1, workspace_id=1, workspace_root=tmp_path, run_id=1, turn=1,
            tool_call_id="call-next",
        ),
    )

    assert filled.status == "success", filled.content
    assert [runtime.terminal_session_id for runtime in terminal.service.session_runtimes(1)] == [
        terminal.terminal_session_id
    ]
    assert terminal.runtime.prefill_pending


def test_keys_typed_during_a_command_keep_the_next_prompt_for_the_user(terminal: _Terminal) -> None:
    """命令运行时敲了 ls 没回车：回到提示符后行编辑器把它读进新的一行。Agent 不能再往这一行填
    （修复前填入被准入，行变成 ``lsecho hi``，还被标成「Agent 填入、用户没碰过」）。"""
    if not _opens_bracketed_paste(terminal.runtime.spec.executable):
        pytest.skip("this shell never accepts a prefill")
    wait_until(lambda: terminal.runtime.accepts_prefill, timeout=10)
    terminal.user("sleep 0.5")
    wait_until(lambda: terminal.runtime._observation.phase == "executing", timeout=5)
    terminal.user_bytes(b"ls")
    wait_until(
        lambda: terminal.runtime._observation.phase == "editing"
        and terminal.runtime._observation.buffer.bracketed_paste,
        timeout=10,
    )

    with pytest.raises(TerminalPrefillRejectedError, match="the user is typing at this prompt"):
        terminal.prefill("echo hi")
    time.sleep(0.5)
    assert terminal.read(tail=1).text.splitlines()[-1].rstrip().endswith("ls")


def test_match_reports_running_command(terminal: _Terminal) -> None:
    terminal.user("sleep 0.3; echo READY-NOW; sleep 30")
    # 锚定整行：只认命令输出的那一行。不加 ^ 时，命令行回显到一半（``…; echo READY-NOW`` 还没接上
    # ``; sleep 30``）就会被匹配到，此时命令还没开始，commandRunning 仍是 False（各 shell 都会偶发）。
    started = terminal.read(
        wait=TerminalWait(until="match", pattern="^READY-NOW$", timeout_ms=10000)
    )
    assert started.wait_result["end_reason"] == "matched", started.text
    # 命令执行中投影 commandRunning，前端据此决定关闭时是否确认。
    assert session_entries(terminal.service, 1)[0]["commandRunning"] is True
    # bash 3.2 在两条简单命令之间（DEBUG trap 内）收到 Ctrl-C 时偶发不报告返回（已知竞态），
    # 等 sleep 真正开始再中断。用户按 Ctrl-C 中断前台命令（Agent 已无 signal 能力，原始字节是用户输入）。
    time.sleep(0.3)
    terminal.user_bytes(b"\x03")
    wait_until(
        lambda: (command := terminal.runtime._observation.latest_command) is not None
        and command.status != "executing",
        timeout=10,
    )
    assert session_entries(terminal.service, 1)[0]["commandRunning"] is False


def test_user_raw_input_and_resize(terminal: _Terminal) -> None:
    service, terminal_session_id = terminal.service, terminal.terminal_session_id
    assert service.require(terminal_session_id, 1).user_input(b"echo typed-by-user\r") == "accepted"
    seen = terminal.read(wait=TerminalWait(until="match", pattern="^typed-by-user$",
                                           timeout_ms=5000))
    assert seen.wait_result["end_reason"] == "matched"
    assert "user typed lines" in seen.text
    service.require(terminal_session_id, 1).resize(30, 100)
    deadline = time.monotonic() + 5
    while time.monotonic() < deadline:
        if geometry(service, terminal_session_id) == (30, 100):
            break
        time.sleep(0.05)
    assert geometry(service, terminal_session_id) == (30, 100)
    size = terminal.run_user("stty size")
    assert any(line.endswith("│30 100") for line in size.text.splitlines()), size.text


def test_quiet_wait_without_command_return(terminal: _Terminal) -> None:
    terminal.user("cat")
    result = terminal.read(
        wait=TerminalWait(until="output_quiet", quiet_ms=300, timeout_ms=5000)
    )
    assert result.wait_result["end_reason"] == "output_quiet"
    assert "executing `cat`" in result.text
    # 用户按 Ctrl-D（POSIX）或 Ctrl-C（Windows）结束前台程序。
    terminal.user_bytes(b"\x03" if HostPlatform.native().windows else b"\x04")
    wait_until(
        lambda: (command := terminal.runtime._observation.latest_command) is not None
        and command.status != "executing",
        timeout=10,
    )


def test_ctrl_left_moves_by_word_in_psreadline(terminal: _Terminal) -> None:
    """目的：xterm 的 Ctrl+← 序列经 ConPTY 变成带 Ctrl 的按键，PSReadLine 按词后退。
    潜在缺陷：ConPTY 把 ``ESC[1;5D`` 当成普通 ←，只退一个字符，插入点落在 ``de|f``。"""
    if not _WINDOWS:
        pytest.skip("PSReadLine word movement is Windows-only")
    wait_until(lambda: terminal.runtime._observation.phase == "editing")
    terminal.user_bytes(b"Write-Output abc def")
    terminal.user_bytes(b"\x1b[1;5D")  # Ctrl+←：退到 def 的开头
    terminal.user_bytes(b"X\r")
    result = terminal.read(wait=TerminalWait(until="match", pattern="^Xdef$", timeout_ms=5000))
    assert result.wait_result["end_reason"] == "matched", result.text
