"""Agent 文件工具遇到设备、管道与无权限路径：如实告诉模型是什么原因，不挂住、不报成工具崩溃。

经真实 ``ToolExecutor`` 调用，handler 抛出的异常会被兜底成「The tool crashed」，所以这里能看出原因有没有
在工具内收敛。用到 FIFO 的用例都在线程里跑并带时限，挂住时不会拖死测试进程。
"""

from __future__ import annotations

import os
import sys
import threading
from collections.abc import Callable, Iterator
from contextlib import contextmanager
from dataclasses import replace
from pathlib import Path
from typing import Any

import pytest

from app.core.tool.execute import tool_executor as tool_executor_module
from app.core.tool.execute.tool_executor import ToolExecutor
from app.core.tool.schemas import ToolCall, ToolExecutionContext, ToolObservation
from app.core.tool.schemas.request_tools import RequestTools
from app.core.tool.tool_registry import ToolRegistry
from app.tools.file_system.path_resolver import PathResolver
from app.tools.tool_handler.file.find_files import FindFilesTool
from app.tools.tool_handler.file.read_file import ReadFileTool
from app.tools.tool_handler.file.search_content import SearchContentTool
from app.tools.tool_handler.file.write_file import WriteFileTool

pytestmark = pytest.mark.skipif(sys.platform == "win32", reason="POSIX 文件类型与目录权限语义")
permission_semantics = pytest.mark.skipif(
    sys.platform == "win32" or os.geteuid() == 0, reason="需要非 root 的目录权限语义"
)


@pytest.fixture(autouse=True)
def _quiet_events(monkeypatch: pytest.MonkeyPatch) -> list[Any]:
    events: list[Any] = []
    monkeypatch.setattr(tool_executor_module, "emit", events.append)
    return events


@pytest.fixture
def workspace(tmp_path: Path) -> Path:
    root = tmp_path / "workspace"
    root.mkdir()
    return root


def _run(tool: Any, root: Path, **arguments: Any) -> ToolObservation:
    import json

    definition = tool.to_definition()
    executor = ToolExecutor(registry=ToolRegistry([definition]))
    context = ToolExecutionContext(
        step_id="step-1", session_id=1, workspace_id=1, workspace_root=root, run_id=1
    )
    return executor.execute(
        ToolCall(tool_name=definition.name, arguments=json.dumps(arguments), call_id="call-1"),
        execution_context=replace(context, tool_call_id="call-1"),
        request_tools=RequestTools(schemas=(), admitted=frozenset({definition.name})),
    )


def _within(seconds: float, action: Callable[[], ToolObservation]) -> ToolObservation:
    """在线程里执行，超时即判失败；FIFO 的写端在测试结束时打开一次，放开可能卡住的读端。"""
    result: list[ToolObservation] = []
    worker = threading.Thread(target=lambda: result.append(action()), daemon=True)
    worker.start()
    worker.join(timeout=seconds)
    assert not worker.is_alive(), "tool call hung"
    return result[0]


@contextmanager
def _unblock_on_exit(fifo: Path) -> Iterator[None]:
    try:
        yield
    finally:
        try:
            os.close(os.open(fifo, os.O_WRONLY | os.O_NONBLOCK))
        except OSError:
            pass


@contextmanager
def _mode(path: Path, mode: int) -> Iterator[None]:
    path.chmod(mode)
    try:
        yield
    finally:
        path.chmod(0o755)


def _assert_reported(observation: ToolObservation, *phrases: str) -> None:
    assert observation.status == "error"
    assert "crashed" not in observation.content
    for phrase in phrases:
        assert phrase in observation.content, observation.content


# ── 设备名只在 Windows 上算设备 ────────────────────────────────────────────────


def test_tools_work_on_files_and_workspaces_named_like_windows_devices(tmp_path: Path) -> None:
    root = tmp_path / "aux" / "project"
    (root / "src").mkdir(parents=True)
    (root / "src" / "aux.c").write_text("int needle(){}\n", encoding="utf-8")
    (root / "con.txt").write_text("needle\n", encoding="utf-8")
    assert _run(ReadFileTool(), root, path="src/aux.c", offset=1, limit=50).status == "success"
    search = _run(
        SearchContentTool(), root, pattern="needle", path=".", file_glob=None, limit=50, offset=0,
        context=0,
    )
    assert search.status == "success" and "aux.c" in search.content
    found = _run(FindFilesTool(), root, pattern="*", path=".", limit=50, offset=0)
    assert found.status == "success" and "con.txt" in found.content
    assert _run(WriteFileTool(), root, path="aux.h", content="x\n").status == "success"


# ── 设备、管道与伪文件 ────────────────────────────────────────────────────────


@pytest.mark.parametrize("path", ["/dev/tty", "/dev/ttys000", "/dev/fd/3", "/proc/self/environ"])
def test_read_rejects_terminals_descriptors_and_proc(path: str, tmp_path: Path) -> None:
    resolved, error = PathResolver(tmp_path).resolve_for_read(path)
    assert resolved is None and "pseudo-file" in error


def test_read_file_rejects_an_open_pipe_descriptor(workspace: Path) -> None:
    """``/dev/fd/N`` 曾能读出本进程任意打开的管道。"""
    read_end, write_end = os.pipe()
    os.write(write_end, b"secret-from-pipe\n")
    os.close(write_end)
    try:
        observation = _within(
            5, lambda: _run(ReadFileTool(), workspace, path=f"/dev/fd/{read_end}", offset=1, limit=50)
        )
    finally:
        os.close(read_end)
    _assert_reported(observation)
    assert "secret-from-pipe" not in observation.content


def test_read_file_on_a_fifo_fails_at_once(workspace: Path) -> None:
    """FIFO 曾挂死在图片探测与文本读取的阻塞打开上。"""
    fifo = workspace / "pipe.txt"
    os.mkfifo(fifo)
    with _unblock_on_exit(fifo):
        observation = _within(
            5, lambda: _run(ReadFileTool(), workspace, path="pipe.txt", offset=1, limit=50)
        )
    _assert_reported(observation, "pipe")


def test_search_skips_a_fifo_gitignore(workspace: Path) -> None:
    (workspace / "a.txt").write_text("needle\n", encoding="utf-8")
    fifo = workspace / ".gitignore"
    os.mkfifo(fifo)
    with _unblock_on_exit(fifo):
        observation = _within(
            10, lambda: _run(FindFilesTool(), workspace, pattern="*.txt", path=".", limit=50, offset=0)
        )
    assert observation.status == "success" and "a.txt" in observation.content


def test_write_file_rejects_devices(workspace: Path) -> None:
    _assert_reported(_run(WriteFileTool(), workspace, path="/dev/null", content="x"), "pseudo-file")


# ── 没有权限 ──────────────────────────────────────────────────────────────────


@permission_semantics
def test_read_file_reports_permission_denied(workspace: Path) -> None:
    locked = workspace / "locked"
    locked.mkdir()
    (locked / "secret.md").write_text("x", encoding="utf-8")
    with _mode(locked, 0):
        observation = _run(ReadFileTool(), workspace, path="locked/secret.md", offset=1, limit=50)
    _assert_reported(observation, "permission denied", "Ask the user")


@permission_semantics
def test_write_file_reports_permission_denied(workspace: Path) -> None:
    locked = workspace / "locked"
    locked.mkdir()
    with _mode(locked, 0):
        observation = _run(WriteFileTool(), workspace, path="locked/new.md", content="x")
    _assert_reported(observation, "permission denied")


@permission_semantics
def test_search_outside_an_unreadable_workspace_still_runs(workspace: Path, tmp_path: Path) -> None:
    """工作区根不可进入时，``.gitignore`` 的存在性判定曾在 try 外抛错，整次搜索报成崩溃。"""
    other = tmp_path / "other"
    other.mkdir()
    (other / "a.txt").write_text("a", encoding="utf-8")
    with _mode(workspace, 0o444):
        observation = _run(
            FindFilesTool(), workspace, pattern="*.txt", path=other.as_posix(), limit=50, offset=0
        )
    assert "crashed" not in observation.content


@permission_semantics
def test_search_tells_unreadable_from_missing(workspace: Path) -> None:
    locked = workspace / "locked"
    (locked / "inner").mkdir(parents=True)
    with _mode(locked, 0):
        unreadable = _run(FindFilesTool(), workspace, pattern="*", path="locked/inner", limit=50, offset=0)
    missing = _run(FindFilesTool(), workspace, pattern="*", path="nope", limit=50, offset=0)
    _assert_reported(unreadable)
    _assert_reported(missing)
    assert unreadable.content != missing.content
