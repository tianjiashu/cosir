"""外部给的模式串只用线性时间引擎匹配（``app/common/linear_regex.py``）。

每条用例都用会让 Python ``re`` 回溯爆炸的模式：旧实现下 ``(a+)+$`` 对一行 27 个字符要 5 秒，期间不让出 GIL，
整个后端停住（心跳也停）；一行 ``.gitignore`` 规则 ``*a*a*a*a*a*a*a*a*b`` 匹配一个路径要 26 秒。
时限按「线性引擎毫秒级、旧实现秒级」取在中间，回退时会明确失败而不是挂住。
"""

from __future__ import annotations

import threading
import time
import uuid
from collections.abc import Callable, Iterator
from contextlib import contextmanager
from pathlib import Path
from types import SimpleNamespace

import pytest
from terminal_test_support import (
    ignore_session_changes,
    requires_terminal_worker,
    user_enter,
    wait_for_integration,
    wait_until,
)

from app.common.linear_regex import LinearRegex
from app.core.tool.schemas import ToolExecutionContext
from app.service import depends
from app.tools.terminal_runtime.session.session_service import TerminalSessionService
from app.tools.tool_handler.file.find_files import FindFilesTool
from app.tools.tool_handler.file.search_content import SearchContentTool
from app.tools.tool_handler.terminal.terminal_read import TerminalReadTool

BACKTRACKING = "(a+)+$"
BOUND_SECONDS = 1.0


@contextmanager
def _heartbeat() -> Iterator[Callable[[], float]]:
    """另一个线程每 10ms 醒一次，记下最长间隔：匹配若不让出 GIL，它会跟着停住。"""
    stop = threading.Event()
    longest = [0.0]

    def beat() -> None:
        last = time.monotonic()
        while not stop.is_set():
            time.sleep(0.01)
            now = time.monotonic()
            longest[0] = max(longest[0], now - last)
            last = now

    thread = threading.Thread(target=beat, daemon=True)
    thread.start()
    try:
        yield lambda: longest[0]
    finally:
        stop.set()
        thread.join()


def test_linear_regex_is_linear_and_rejects_what_needs_backtracking() -> None:
    started = time.monotonic()
    assert not LinearRegex.compile(BACKTRACKING).search("a" * 26 + "b")
    assert time.monotonic() - started < BOUND_SECONDS
    assert LinearRegex.compile("(?i)error: \\w+").search("x ERROR: boom")
    assert LinearRegex.compile(BACKTRACKING) is LinearRegex.compile(BACKTRACKING)
    for unsupported in ("(?<=a)b", "(?=a)", "(a)\\1"):
        with pytest.raises(ValueError, match=r"invalid regex \(RE2 syntax\)"):
            LinearRegex.compile(unsupported)


def test_search_content_with_a_backtracking_pattern_stays_bounded(tmp_path: Path) -> None:
    (tmp_path / "log.txt").write_text("a" * 28 + "b\n", encoding="utf-8")
    context = ToolExecutionContext(
        step_id="s", session_id=1, workspace_id=1, workspace_root=tmp_path, run_id=1, turn=1
    )

    with _heartbeat() as longest_pause:
        started = time.monotonic()
        observation = SearchContentTool().execute(
            pattern=BACKTRACKING, path=".", execution_context=context
        )
        elapsed = time.monotonic() - started

    assert observation.status == "success"
    assert elapsed < BOUND_SECONDS and longest_pause() < BOUND_SECONDS


@requires_terminal_worker
@pytest.mark.usefixtures("isolated_storage")
def test_terminal_read_with_a_backtracking_pattern_does_not_freeze_the_backend(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """真实 worker 与 zsh：搜索在终端锁里进行，旧实现下锁和 GIL 一起被占满数秒。"""
    monkeypatch.setenv("HOME", str(tmp_path))
    monkeypatch.setenv("ZDOTDIR", str(tmp_path))
    terminals = TerminalSessionService(on_sessions_changed=ignore_session_changes)

    def accessor() -> TerminalSessionService:
        return terminals

    # 进程单例带 lru_cache 接口（依赖重置时会调用），换成本用例的实例。
    accessor.cache_info = lambda: SimpleNamespace(currsize=0)  # type: ignore[attr-defined]
    accessor.cache_clear = lambda: None  # type: ignore[attr-defined]
    monkeypatch.setattr(depends, "get_terminal_session_service", accessor)
    runtime = terminals.start(session_id=1, cwd=str(tmp_path), shell="zsh")  # noqa: S604 - 真实 zsh
    try:
        wait_for_integration(runtime)
        before = runtime._observation.command_counter
        user_enter(runtime, "echo " + "a" * 26 + "b")
        wait_until(
            lambda: (command := runtime._observation.latest_command) is not None
            and command.number > before
            and command.status != "executing",
            timeout=10,
        )
        context = ToolExecutionContext(
            step_id="s",
            session_id=1,
            workspace_id=1,
            workspace_root=tmp_path,
            run_id=1, turn=1,
            tool_call_id=f"call-{uuid.uuid4().hex}",
        )

        with _heartbeat() as longest_pause:
            started = time.monotonic()
            observation = TerminalReadTool().execute(
                terminal_id=runtime.terminal_session_id,
                pattern=BACKTRACKING,
                execution_context=context,
            )
            elapsed = time.monotonic() - started
            snapshot_started = time.monotonic()
            runtime.snapshot()
            snapshot_elapsed = time.monotonic() - snapshot_started
    finally:
        terminals.shutdown()

    assert observation.status == "success", observation.content
    assert elapsed < BOUND_SECONDS and longest_pause() < BOUND_SECONDS
    assert snapshot_elapsed < BOUND_SECONDS


def test_a_malicious_gitignore_rule_cannot_stall_file_search(tmp_path: Path) -> None:
    """规则来自仓库：用户打开这样的仓库，旧实现下每次 find_files 都冻住后端。"""
    (tmp_path / ".gitignore").write_text("*a" * 8 + "*b\n", encoding="utf-8")
    (tmp_path / ("a" * 52)).write_text("x", encoding="utf-8")
    context = ToolExecutionContext(
        step_id="s", session_id=1, workspace_id=1, workspace_root=tmp_path, run_id=1, turn=1
    )

    with _heartbeat() as longest_pause:
        started = time.monotonic()
        observation = FindFilesTool().execute(pattern="*", path=".", execution_context=context)
        elapsed = time.monotonic() - started

    assert observation.status == "success"
    assert "a" * 52 in (observation.content or "")
    assert elapsed < BOUND_SECONDS and longest_pause() < BOUND_SECONDS
