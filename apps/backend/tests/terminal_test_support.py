"""终端单元测试共用替身：按 worker 协议喂事件的假 worker 与 service 构造。

假 worker 不模拟 ANSI 渲染：测试直接注入已渲染的屏幕行与滚出历史（物理行，软换行行不带
``\\n``），真实渲染由 Rust 与 PTY 集成测试覆盖。
"""

from __future__ import annotations

import os
import threading
import time
from collections.abc import Callable
from pathlib import Path
from typing import Any

import pytest

from app.common.host_platform import HostPlatform
from app.tools.terminal_runtime.session.session_service import TerminalSessionService


def terminal_worker_path() -> Path:
    """真实 worker 二进制：环境变量优先，否则用本仓 ``cargo build`` 的调试产物。"""

    configured = os.environ.get("CODING_AGENT_TERMINAL_WORKER")
    if configured:
        return Path(configured)
    name = "terminal-worker" + HostPlatform.native().executable_suffix
    return Path(__file__).resolve().parents[3] / "target" / "debug" / name


# 真跑命令的用例（execute_terminal 与交互终端）都经 worker 启动进程：没构建时跳过。
requires_terminal_worker = pytest.mark.skipif(
    not terminal_worker_path().is_file(), reason="terminal-worker binary is not built"
)


class FakeWorker:
    pid = 4321
    rows = 24
    columns = 80
    integration_ready = False

    def __init__(self) -> None:
        self.geometry = {"rows": self.rows, "columns": self.columns}
        self.callback: Callable[[dict[str, Any]], None] | None = None
        self.writes: list[dict[str, Any]] = []
        self.resizes: list[tuple[int, int]] = []
        self.closed = False
        self.on_write: Callable[[FakeWorker, dict[str, Any]], None] | None = None
        self.instance_id = ""
        self._last_screen: dict[str, Any] = {
            "rows": self.rows,
            "columns": self.columns,
            "lines": [{"text": "", "wrapped": False}] * self.rows,
            "cursor": {"row": 0, "column": 0},
            "alternate": False,
            "bracketed_paste": False,
        }

    def start(self, spec: Any, cwd: str, on_event: Callable[[dict[str, Any]], None]) -> None:
        self.callback = on_event
        if self.integration_ready:
            on_event({"type": "shell", "event": {"kind": "ready", "shell": "zsh", "version": "5"}})
        else:
            on_event({"type": "shell", "event": {"kind": "unavailable", "reason": "test"}})

    def write(self, input: dict[str, Any]) -> None:
        self.writes.append(dict(input))
        if self.on_write is not None:
            self.on_write(self, dict(input))

    def resize(self, rows: int, columns: int) -> None:
        self.resizes.append((rows, columns))

    def close(self) -> None:
        self.closed = True

    # ---- 事件注入 ----

    def emit(self, event: dict[str, Any]) -> None:
        assert self.callback is not None
        self.callback(event)

    def output(self, data: bytes = b"x") -> None:
        self.emit({"type": "output", "data": data})

    def screen(
        self,
        rows: list[str | tuple[str, bool]],
        *,
        cursor: tuple[int, int] = (0, 0),
        history: list[str] | None = None,
        alternate: bool = False,
        size: tuple[int, int] | None = None,
        bracketed_paste: bool = False,
    ) -> None:
        height, width = size or (self.rows, self.columns)
        lines = [
            {"text": row, "wrapped": False}
            if isinstance(row, str)
            else {"text": row[0], "wrapped": row[1]}
            for row in rows
        ]
        lines += [{"text": "", "wrapped": False}] * (height - len(lines))
        self._last_screen = {
            "rows": height,
            "columns": width,
            "lines": lines,
            "cursor": {"row": cursor[0], "column": cursor[1]},
            "alternate": alternate,
            "bracketed_paste": bracketed_paste,
        }
        if history:
            self.emit({"type": "history", "lines": history})
        self.emit({"type": "screen", "screen": self._last_screen})

    def prompt(self, cwd: str) -> None:
        """回到提示符、行编辑器就绪：真实 shell 先发提示符标记，行编辑器随后开启粘贴模式（画面不变）。

        要模拟不开粘贴模式的 shell（如 macOS 自带的 bash 3.2），只发 ``shell("shell_prompt", ...)``。
        """
        self.shell("shell_prompt", cwd=cwd)
        self._last_screen = {**self._last_screen, "bracketed_paste": True}
        self.emit({"type": "screen", "screen": self._last_screen})

    def shell(self, kind: str, **fields: Any) -> None:
        self.emit({"type": "shell", "event": {"kind": kind, **fields}})

    def exit(self, code: int = 0) -> None:
        self.emit({"type": "exit", "reason": "exited", "exit_code": code})


class ReadyWorker(FakeWorker):
    integration_ready = True


def make_service(
    monkeypatch: Any,
    *,
    worker_type: type[FakeWorker] = FakeWorker,
    on_changed: Callable[[int], None] | None = None,
) -> tuple[TerminalSessionService, list[FakeWorker]]:
    """只在具体构造边界替换 worker，收集每个会话独立创建的替身。"""

    workers: list[FakeWorker] = []

    def construct(instance_id: str) -> FakeWorker:
        worker = worker_type()
        worker.instance_id = instance_id
        workers.append(worker)
        return worker

    monkeypatch.setattr(
        "app.tools.terminal_runtime.session.session_runtime.ProcessTerminalWorker", construct
    )
    monkeypatch.setattr(
        "app.tools.terminal_runtime.session.session_service.resolve_session_shell",
        lambda shell, integration="auto", **_: _spec(shell, integration),
    )
    return TerminalSessionService(on_sessions_changed=on_changed or ignore_session_changes), workers


def ignore_session_changes(_session_id: int) -> None:
    """会话变化的通知替身：测试不接 snapshot 投影时用。"""


def _spec(shell: str, integration: str) -> Any:
    from app.tools.terminal_runtime.worker_client import ShellSpec

    kind = "zsh" if shell == "auto" else shell
    return ShellSpec(kind, f"/bin/{kind}", (f"/bin/{kind}",), integration)


def start(
    service: TerminalSessionService, tmp_path: Any, *, session_id: int = 1, shell: str = "auto"
) -> str:
    runtime = service.start(
        session_id=session_id,
        cwd=str(tmp_path),
        shell=shell,
    )
    return runtime.terminal_session_id


def user_enter(runtime: Any, text: str = "") -> None:
    """以用户身份敲一行（原文 + 回车）：与终端 WS 的 raw 帧同一路径，Agent 不再有这条路径。"""
    assert runtime.user_input((text + "\r").encode()) == "accepted"


def wait_for_integration(runtime: Any, timeout: float = 5.0) -> None:
    """真 worker 的 shell 集成异步就绪：带超时轮询到 ready，供需要提示符的用例使用。"""
    wait_until(lambda: runtime.snapshot().integration == "ready", timeout=timeout)


def never() -> bool:
    return False


def session_view(
    service: TerminalSessionService, terminal_session_id: str, session_id: int = 1
) -> Any:
    """测试检查用：会话当前快照。"""
    return service.require(terminal_session_id, session_id).snapshot()


def session_entries(service: TerminalSessionService, session_id: int = 1) -> list[dict[str, Any]]:
    """该 Session 的 Transport 会话条目（生产投影同一路径：快照 → ``to_terminal_session``）。"""
    from app.assistant_transport.state.conversation_state_terminal import (
        to_terminal_session,
    )

    return [dict(to_terminal_session(r.snapshot())) for r in service.session_runtimes(session_id)]


def geometry(
    service: TerminalSessionService, terminal_session_id: str, session_id: int = 1
) -> tuple[int, int]:
    """测试检查用：会话当前屏幕尺寸（跟随 worker screen 事件）。"""
    buffer = service.require(terminal_session_id, session_id)._observation.buffer
    return buffer.rows, buffer.columns


def active_session_ids(service: TerminalSessionService, session_id: int = 1) -> list[str]:
    return [
        str(entry["terminalSessionId"])
        for entry in session_entries(service, session_id)
        if entry["status"] in ("starting", "running")
    ]


def run_in_thread(target: Callable[[], Any]) -> tuple[threading.Thread, dict[str, Any]]:
    box: dict[str, Any] = {}

    def run() -> None:
        try:
            box["result"] = target()
        except BaseException as exc:
            box["error"] = exc

    thread = threading.Thread(target=run, daemon=True)
    thread.start()
    return thread, box


def wait_until(predicate: Callable[[], bool], timeout: float = 2.0) -> None:
    deadline = time.monotonic() + timeout
    while not predicate():
        if time.monotonic() > deadline:
            raise AssertionError("condition not reached")
        time.sleep(0.01)


def run_local_command(
    command: str,
    cwd: Any,
    timeout: float,
    *,
    shell: str = "auto",
) -> tuple[Any, Any]:
    """直接跑 ``LocalExecutionBackend``（不经工具层），返回 (结局, 输出汇总)。

    输出归调用方持有的 ``CommandOutput``：谁创建谁封存，所以直接调后端的测试也要自己建、自己
    ``finish`` 再读它。
    """
    from app.common.config.constant import Constant
    from app.tools.terminal_runtime.command.command_output import CommandOutput
    from app.tools.terminal_runtime.command.local_backend import LocalExecutionBackend

    output = CommandOutput(session_id=1, model_budget_chars=Constant.Tools.MAX_OUTPUT_CHARS)
    from app.tools.terminal_runtime.permissions.execution_policy import TerminalExecutionPolicy

    result = LocalExecutionBackend().execute(
        command,
        str(cwd),
        timeout,
        output,
        shell=shell,
        policy=TerminalExecutionPolicy(full_access=True, network=True),
    )
    output.finish()
    return result, output.summary()
