"""列出本机进程的命令行，供端到端场景找被测命令留下的孤儿进程。

不引入 psutil（后端依赖里没有）：Linux 直接读 ``/proc/<pid>/cmdline``（busybox 等精简系统的 ``ps`` 不认 ``-o``），
其他 POSIX（macOS）退回 ``ps -axo pid=,command=``。Windows 不在本目录当前的覆盖范围内，调用即报错而不是静默返回空表
——空表会让「没有孤儿」的断言假通过。
"""

from __future__ import annotations

import os
import subprocess
import sys
from pathlib import Path


def list_processes() -> list[tuple[int, str]]:
    """返回 ``(pid, 命令行)``；命令行是 argv 以空格连接（读不到的进程，如刚退出或内核线程，跳过）。"""
    if sys.platform.startswith("linux"):
        out = []
        for entry in Path("/proc").iterdir():
            if not entry.name.isdigit():
                continue
            try:
                raw = (entry / "cmdline").read_bytes()
            except OSError:
                continue
            if raw:
                out.append(
                    (
                        int(entry.name),
                        " ".join(raw.rstrip(b"\0").decode(errors="replace").split("\0")),
                    )
                )
        return out
    if os.name == "posix":
        lines = subprocess.run(
            ["ps", "-axo", "pid=,command="], capture_output=True, text=True, check=True
        ).stdout
        out = []
        for line in lines.splitlines():
            pid, _, cmd = line.strip().partition(" ")
            out.append((int(pid), cmd.strip()))
        return out
    raise NotImplementedError(f"process_scan 不支持 {sys.platform}")
