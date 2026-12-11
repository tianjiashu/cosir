"""写法守卫：操作系统事实与平台专属 API 只在 ``app/common/host_platform`` 里出现，别处向 ``HostPlatform`` 要。

为什么守：同一件平台事实各处自己探测时口径会分叉（macOS 上有的按不区分大小写比较、有的不；``os.path.normcase``
在 macOS 上什么都不做），测试也各自改 ``sys.platform`` 或替换模块来模拟平台、只骗过一部分代码；平台专属 API
（``os.killpg``、``start_new_session=``、``signal.SIGKILL``）散在业务里，Windows 上直到跑到那一行才炸。

守的是一类写法，按 AST 识别，换个写法绕不过去：

- 平台判断：``os.name`` / ``sys.platform`` / ``platform`` 模块（含 ``from sys import platform``、
  ``import platform as p``、``getattr(sys, "platform")``、``importlib.import_module("platform")``），以及比较或
  ``match`` 里的平台 id 字面量（``"darwin"``、``"win32"``、``"linux"``、``"nt"``、``"posix"``）。
- 平台专属模块：``ntpath``、``posixpath``、``msvcrt``、``winreg``、``fcntl``、``pwd``、``grp``、``termios``、
  ``tty``、``pty``、``resource``、``_winapi``。
- 平台专属 API：进程组与会话（``os.killpg``、``os.setsid``、``start_new_session=``、``preexec_fn=``、
  ``creationflags=``）、只在 POSIX 存在的信号（``signal.SIGKILL``、``SIGHUP``……）、用户与组号、路径分隔符
  （``os.sep`` / ``os.altsep``）、``ctypes.windll`` 一族，以及只在某个平台存在的属性（``st_file_attributes``、
  ``O_BINARY``、``O_NONBLOCK``、``CREATE_NO_WINDOW``）。

范围是 ``app/**`` 与 ``tests/**``；放行平台包本身、测试的平台标记模块（``tests/platform_marks.py``）与真实后端
端到端套件（``tests/e2e_real/**``，独立进程里按真实环境运行）。确有理由的例外进 ``_ALLOWED``，写明理由；
例外不再出现时守卫同样报错，免得白名单只增不减。
"""

from __future__ import annotations

import ast
from pathlib import Path

_BACKEND = Path(__file__).resolve().parents[1]
_SCANNED = ("app", "tests")
_EXEMPT_PREFIXES = ("app/common/host_platform/", "tests/e2e_real/")
_EXEMPT_FILES = frozenset({"tests/platform_marks.py"})

_MODULES = frozenset(
    {
        "platform",
        "ntpath",
        "posixpath",
        "msvcrt",
        "winreg",
        "_winapi",
        "fcntl",
        "pwd",
        "grp",
        "termios",
        "tty",
        "pty",
        "resource",
    }
)
# (对象名, 属性名)。对象按名字末段比较（``paths.sys.platform`` 同样算）；``from os import killpg`` 与
# ``getattr(os, "killpg")`` 按同一张表认。
_QUALIFIED = frozenset(
    {
        ("os", "name"),
        ("sys", "platform"),
        ("sys", "getwindowsversion"),
        ("os", "uname"),
        ("path", "normcase"),
        # 路径分隔符：要分隔符问 ``HostPlatform.separators``。
        ("os", "sep"),
        ("os", "altsep"),
        ("path", "sep"),
        ("path", "altsep"),
        # 进程组、会话与用户号：只在 POSIX 存在。
        *(
            ("os", name)
            for name in (
                "killpg",
                "setsid",
                "setpgrp",
                "setpgid",
                "getpgid",
                "getpgrp",
                "getsid",
                "fork",
                "forkpty",
                "getuid",
                "geteuid",
                "getgid",
                "getegid",
                "startfile",
            )
        ),
        # 只在 POSIX（或只在 Windows）存在的信号与信号机制。
        *(
            ("signal", name)
            for name in (
                "SIGKILL",
                "SIGHUP",
                "SIGQUIT",
                "SIGUSR1",
                "SIGUSR2",
                "SIGALRM",
                "SIGCHLD",
                "SIGSTOP",
                "SIGCONT",
                "SIGTSTP",
                "SIGPIPE",
                "SIGWINCH",
                "pthread_kill",
                "alarm",
                "setitimer",
                "CTRL_C_EVENT",
                "CTRL_BREAK_EVENT",
            )
        ),
        ("ctypes", "WinDLL"),
        ("ctypes", "windll"),
        ("ctypes", "oledll"),
        ("ctypes", "WinError"),
        ("ctypes", "wintypes"),
    }
)
# 只在某个平台上存在的属性，不论挂在什么对象上。
_PLATFORM_ONLY_ATTRIBUTES = frozenset(
    {
        "st_file_attributes",
        "O_BINARY",
        "O_NONBLOCK",
        "O_DIRECTORY",
        "CREATE_NO_WINDOW",
        "CREATE_NEW_PROCESS_GROUP",
        "DETACHED_PROCESS",
        "STARTUPINFO",
    }
)
# ``subprocess.Popen`` 一族里语义只属于某个平台的关键字参数：要脱离后端用 ``detached_process_options()``。
_PLATFORM_ONLY_KEYWORDS = frozenset(
    {"start_new_session", "preexec_fn", "process_group", "creationflags", "startupinfo"}
)
# 平台 id 字面量：出现在比较或 ``match`` 里就是在按平台名分支。
_PLATFORM_IDS = frozenset({"darwin", "win32", "linux", "nt", "posix"})
_DYNAMIC_IMPORTS = frozenset({"import_module", "__import__"})
_ATTRIBUTE_PROBES = frozenset({"getattr", "hasattr"})

# (相对路径, 违规写法) -> 理由。
_ALLOWED: dict[tuple[str, str], str] = {
    ("tests/process_tree_support.py", "ctypes.WinDLL"): (
        "测试专用的 Windows 进程树查询（ToolHelp 快照与 OpenProcess），用来核对 Worker 的清理结果；"
        "它是测试的观测手段，不是产品要的平台事实，放进 HostPlatform 只会让产品代码多出没人用的能力"
    ),
    ("tests/process_tree_support.py", "ctypes.wintypes"): "同上：Windows 进程树查询的参数类型",
    ("tests/test_file_tools_unreadable_paths.py", ".O_NONBLOCK"): (
        "模块 skip_on win32：以非阻塞方式打开 FIFO 写端，解除被测读取的阻塞；是测试的造场手段"
    ),
    ("tests/test_local_backend_process_cleanup.py", "signal.SIGKILL"): (
        "模块 skip_on win32：用例失败时强杀残留的单个进程（不是组长，kill_process_group 够不着）"
    ),
    ("tests/test_local_backend_process_cleanup.py", "signal.SIGHUP"): (
        "模块 skip_on win32：断言 Worker 报回的结局信号就是 SIGHUP，信号值本身是被测事实"
    ),
    ("tests/test_terminal_worker_integration.py", "signal.SIGKILL"): (
        "只被 skip_on win32 的用例走到：失败时强杀残留的单个进程（不是组长，kill_process_group 够不着）"
    ),
}


def _tail(node: ast.expr) -> str | None:
    if isinstance(node, ast.Name):
        return node.id
    if isinstance(node, ast.Attribute):
        return node.attr
    return None


def _string(node: ast.expr | None) -> str | None:
    return node.value if isinstance(node, ast.Constant) and isinstance(node.value, str) else None


def _platform_ids_in(node: ast.expr, *, collections: bool = True) -> list[str]:
    if isinstance(node, ast.Tuple | ast.List | ast.Set):
        if not collections:
            return []
        return [value for element in node.elts for value in _platform_ids_in(element)]
    value = _string(node)
    return [value] if value in _PLATFORM_IDS else []


def _qualified(owner: str | None, attribute: str) -> str | None:
    if (owner, attribute) in _QUALIFIED:
        return f"{owner}.{attribute}"
    if attribute in _PLATFORM_ONLY_ATTRIBUTES:
        return f".{attribute}"
    return None


def _module_import(name: str) -> str | None:
    return f"import {name}" if name.split(".")[0] in _MODULES else None


def _violations_of(node: ast.AST) -> list[str]:
    if isinstance(node, ast.Import):
        return [usage for alias in node.names if (usage := _module_import(alias.name))]
    if isinstance(node, ast.ImportFrom):
        if node.level or not node.module:
            return []
        if usage := _module_import(node.module):
            return [usage]
        owner = node.module.rsplit(".", 1)[-1]
        return [usage for alias in node.names if (usage := _qualified(owner, alias.name))]
    if isinstance(node, ast.Attribute):
        usage = _qualified(_tail(node.value), node.attr)
        return [usage] if usage else []
    if isinstance(node, ast.Call):
        found = [
            f"{keyword.arg}=" for keyword in node.keywords if keyword.arg in _PLATFORM_ONLY_KEYWORDS
        ]
        function = _tail(node.func)
        first = node.args[0] if node.args else None
        if function in _ATTRIBUTE_PROBES and len(node.args) >= 2 and first is not None:
            attribute = _string(node.args[1])
            if attribute and (usage := _qualified(_tail(first), attribute)):
                found.append(usage)
        elif function in _DYNAMIC_IMPORTS and (name := _string(first)):
            if usage := _module_import(name):
                found.append(usage)
        return found
    if isinstance(node, ast.Compare):
        # 标量等于平台 id、或属于一组平台 id 都是按平台名分支；两组平台 id 整体相等（核对平台清单）不是。
        values = _platform_ids_in(node.left, collections=False)
        for operator, operand in zip(node.ops, node.comparators, strict=True):
            membership = isinstance(operator, ast.In | ast.NotIn)
            values.extend(_platform_ids_in(operand, collections=membership))
        return [f'"{value}" in comparison' for value in values]
    if isinstance(node, ast.MatchValue):
        return [f'"{value}" in comparison' for value in _platform_ids_in(node.value)]
    return []


def violations_in(source: str) -> list[tuple[int, str]]:
    """返回 ``(行号, 违规写法)``；违规写法形如 ``sys.platform``、``import fcntl``、``start_new_session=``。"""

    found: list[tuple[int, str]] = []
    for node in ast.walk(ast.parse(source)):
        line = getattr(node, "lineno", 0)
        found.extend((line, usage) for usage in _violations_of(node))
    return sorted(found)


def _scanned_files() -> list[tuple[str, Path]]:
    files = []
    for top in _SCANNED:
        for path in sorted((_BACKEND / top).rglob("*.py")):
            relative = path.relative_to(_BACKEND).as_posix()
            if relative in _EXEMPT_FILES or relative.startswith(_EXEMPT_PREFIXES):
                continue
            files.append((relative, path))
    return files


def test_platform_facts_are_only_read_inside_host_platform() -> None:
    hits: dict[tuple[str, str], list[int]] = {}
    for relative, path in _scanned_files():
        for line, usage in violations_in(path.read_text(encoding="utf-8")):
            hits.setdefault((relative, usage), []).append(line)
    unexpected = {key: lines for key, lines in hits.items() if key not in _ALLOWED}
    assert not unexpected, (
        "向 HostPlatform 要平台事实（app/common/host_platform），测试用 tests/platform_marks：\n"
        + "\n".join(
            f"  {relative}:{lines} {usage}"
            for (relative, usage), lines in sorted(unexpected.items())
        )
    )
    stale = sorted(set(_ALLOWED) - set(hits))
    assert not stale, f"白名单里的例外已不再出现，删掉它们：{stale}"


def _usages(source: str) -> list[str]:
    return [usage for _, usage in violations_in(source)]


def test_guard_recognizes_platform_checks_in_every_written_form() -> None:
    cases = {
        "a = os.name == 'nt'": ["os.name", '"nt" in comparison'],
        "b = paths.sys.platform": ["sys.platform"],
        "from sys import platform": ["sys.platform"],
        "from sys import platform as p": ["sys.platform"],
        "import platform as x": ["import platform"],
        "from platform import system": ["import platform"],
        "c = getattr(sys, 'platform')": ["sys.platform"],
        "c = getattr(os, 'name', 'posix')": ["os.name"],
        "m = importlib.import_module('platform')": ["import platform"],
        "m = __import__('msvcrt')": ["import msvcrt"],
        "ok = HostPlatform.current().id == 'darwin'": ['"darwin" in comparison'],
        "ok = pid in {'win32', 'linux'}": ['"linux" in comparison', '"win32" in comparison'],
        "ok = 'posix' != kind": ['"posix" in comparison'],
        "ok = kind not in ('nt',)": ['"nt" in comparison'],
        "match kind:\n    case 'darwin':\n        pass": ['"darwin" in comparison'],
        "d = os.path.normcase('A')": ["path.normcase"],
    }
    for source, expected in cases.items():
        assert sorted(_usages(source)) == sorted(expected), source


def test_guard_recognizes_platform_only_modules_and_apis() -> None:
    cases = {
        "import fcntl": ["import fcntl"],
        "from ntpath import splitdrive": ["import ntpath"],
        "import winreg": ["import winreg"],
        "os.killpg(pid, 9)": ["os.killpg"],
        "from os import killpg": ["os.killpg"],
        "kill = getattr(os, 'killpg', None)": ["os.killpg"],
        "ok = hasattr(os, 'setsid')": ["os.setsid"],
        "os.setsid()": ["os.setsid"],
        "uid = os.geteuid()": ["os.geteuid"],
        "subprocess.Popen(args, start_new_session=True)": ["start_new_session="],
        "subprocess.Popen(args, preexec_fn=os.setpgrp)": ["os.setpgrp", "preexec_fn="],
        "subprocess.Popen(args, creationflags=flags)": ["creationflags="],
        "os.kill(pid, signal.SIGKILL)": ["signal.SIGKILL"],
        "from signal import SIGHUP": ["signal.SIGHUP"],
        "signal.pthread_kill(tid, signal.SIGINT)": ["signal.pthread_kill"],
        "root = text.rstrip(os.sep)": ["os.sep"],
        "alt = os.altsep": ["os.altsep"],
        "e = ctypes.WinDLL('kernel32')": ["ctypes.WinDLL"],
        "e = ctypes.windll.kernel32": ["ctypes.windll"],
        "f = os.lstat('.').st_file_attributes": [".st_file_attributes"],
        "g = os.O_BINARY | os.O_NONBLOCK": [".O_BINARY", ".O_NONBLOCK"],
        "h = subprocess.CREATE_NO_WINDOW": [".CREATE_NO_WINDOW"],
    }
    for source, expected in cases.items():
        assert sorted(_usages(source)) == sorted(expected), source


def test_guard_ignores_portable_lookalikes() -> None:
    source = "\n".join(
        [
            "import os, sys, ctypes, signal",
            "ok = sys.prefix, record.name, os.pathsep, signal.SIGINT, signal.SIGTERM",
            "kind = 'linux'",
            "HostPlatform.of('win32')",
            "same = name == 'darwin_cache'",
            "listed = set(platforms) == {'darwin', 'linux', 'win32'}",
            "getattr(record, 'name')",
        ]
    )
    assert _usages(source) == []
