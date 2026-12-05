"""守卫：文件内容的原子写只能有一个实现（``app/common/atomic_write.py``）。

「同目录唯一临时文件 → fsync → ``os.replace`` → 目录项同步」这套协议曾在 ``file_store`` 与
``bootstate`` 各抄一份，并已经漂移（其中一路漏了目录同步）。新写盘点一律调用
``atomic_write_bytes``；移动既有整文件 / 整目录的场合不是写内容，进白名单并写理由。
"""

from __future__ import annotations

import ast
from pathlib import Path

_APP_DIR = Path(__file__).resolve().parents[1] / "app"
_ATOMIC_WRITE = Path("app/common/atomic_write.py")
_PROTOCOL_CALLS = frozenset({"tempfile.mkstemp", "tempfile.NamedTemporaryFile", "os.replace"})

# 例外：移动既有整文件，不产生新内容，原子写协议不适用。
_OS_REPLACE_EXCEPTIONS = {
    Path("app/common/config/logging/handler/date_size_rotating.py"): "日志分片轮转：整文件改名",
}


def _dotted(node: ast.AST) -> str:
    if isinstance(node, ast.Attribute):
        return f"{_dotted(node.value)}.{node.attr}"
    if isinstance(node, ast.Name):
        return node.id
    return ""


def protocol_calls(source: str) -> list[tuple[int, str]]:
    """返回 ``(行号, 被调用的协议名)``：自己实现原子写时会摸到的调用。"""

    calls: list[tuple[int, str]] = []
    for node in ast.walk(ast.parse(source)):
        if isinstance(node, ast.Call) and (name := _dotted(node.func)) in _PROTOCOL_CALLS:
            calls.append((node.lineno, name))
    return sorted(calls)


def test_atomic_write_protocol_has_a_single_implementation() -> None:
    violations: list[str] = []
    for path in sorted(_APP_DIR.rglob("*.py")):
        relative = path.relative_to(_APP_DIR.parent)
        if relative == _ATOMIC_WRITE:
            continue
        for lineno, name in protocol_calls(path.read_text(encoding="utf-8")):
            if name == "os.replace" and relative in _OS_REPLACE_EXCEPTIONS:
                continue
            violations.append(f"{relative}:{lineno}: {name}")
    message = "原子写只允许 app/common/atomic_write.py 自己实现，其余写盘点调用 atomic_write_bytes"
    assert violations == [], message


def test_detector_flags_each_shape() -> None:
    source = """
import os
import tempfile

def a(path):
    return tempfile.mkstemp(dir=str(path.parent))

def b(data):
    with tempfile.NamedTemporaryFile("wb") as file:
        file.write(data)

def c(tmp, target):
    os.replace(tmp, target)

def d(path):
    with path.open("wb") as file:
        file.write(b"x")
"""
    assert [name for _, name in protocol_calls(source)] == [
        "tempfile.mkstemp",
        "tempfile.NamedTemporaryFile",
        "os.replace",
    ]
