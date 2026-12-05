"""事件循环 IO 守卫（pytest 插件，由 ``tests/conftest.py`` 的 ``pytest_plugins`` 注册）。

守两条不变量（AGENTS.md「后端架构」：事件循环上不做阻塞 IO）：

1. app 协程里不直接做 SQL 或文件 IO——这些同步段应经 ``asyncio.to_thread`` 或同步路由进线程池；
2. 执行事件不在事件循环线程上交出——sink 的消费方（projector）会读写库与快照，交出事件本身就是同步 IO。

为什么 ``tests/test_event_loop_blocking.py`` 的心跳测不出来：心跳只量「事件循环停顿多久」，只有在另一个
线程恰好占着库、且被测路径恰好撞上时才会停顿。WAL 下读不被写挡住，读库的违规永远不停顿；Session 状态推送
没有订阅者时不读库，测试里多数路径根本不走到 IO；即便走到，无竞争时一次 SQLite 调用只有微秒级，量不出来。
停顿是后果，这里直接记「在循环线程上发生了 IO」这一事实，与竞争、耗时无关。

判定口径：当前线程有运行中的事件循环（``asyncio.get_running_loop()`` 不抛），且调用栈上有 ``app/`` 下的协程
（或异步生成器）帧。只认 app 协程，是因为测试自己在 async 用例里直接调同步 service 是测试的写法，不是产品
路径；只有 app 协程把同步 IO 带上循环线程才是要修的违规。从 IO 往外找 app 协程的途中先遇到测试代码帧的也不记：
那是 app 协程调用的测试替身（假模型、假驱动）自己做的 IO。栈上从 app 帧往内经过导入机制
（``<frozen importlib ...>``）的 IO 视为函数内延迟导入，不记。

只管共享的事件循环（后端主循环、MCP 连接池的循环）：anyio 为同步代码调异步接口临时开的私有循环（线程名
``asyncio-portal-*``）只服务那一次调用，阻塞它不牵连别人，不记。

看不到的：没有审计事件的系统调用（``os.stat`` / ``os.path.exists`` / ``Path.is_file`` 等）、对已打开文件的
``read`` / ``write``（只在 ``open`` 时记一次）、锁与 ``threading.Event`` 等同步原语的等待、子进程与网络调用。

有违规的用例在 teardown 阶段失败（报错列出入口与调用点）；会话结束在终端摘要按「协程入口 → 调用点」聚合打印，
设置了环境变量 ``EVENT_LOOP_IO_REPORT``（值为输出路径）时另写一份 JSON。

开销与副作用：审计钩子对进程内每个审计事件都会被调用，所以先按事件名过滤、再判运行中事件循环、最后才走栈。
``sys.addaudithook`` 装上后无法移除，本模块导入即对整个 pytest 进程生效；SQL 监听挂在 ``Engine`` 类上，
对进程内全部引擎生效。
"""

from __future__ import annotations

import asyncio
import inspect
import json
import os
import re
import sys
import threading
from collections import Counter
from collections.abc import Callable, Generator
from dataclasses import asdict, dataclass
from pathlib import Path
from types import FrameType

import pytest
from sqlalchemy import event
from sqlalchemy.engine import Engine

from app.core.events import event_sink as event_sink_module

# ``join(..., "")`` 补上本机分隔符：帧里的文件名是本机写法，按目录前缀比较。
_APP_DIR = os.path.join(Path(__file__).resolve().parent.parent / "app", "")
_TESTS_DIR = os.path.join(Path(__file__).resolve().parent, "")
# 测试基础设施：conftest 注入的事件出口与本模块的包装在每条事件链路上，不算「测试替身发起」。
_INFRASTRUCTURE = frozenset({str(Path(__file__).resolve()), _TESTS_DIR + "conftest.py"})
_STORAGE_DIR = os.path.join(_APP_DIR, "storage", "")
_EVENT_SINK_FILE = str(Path(event_sink_module.__file__).resolve())
_ASYNC_FLAGS = inspect.CO_COROUTINE | inspect.CO_ASYNC_GENERATOR
_IO_EVENTS = frozenset({"open", "os.listdir", "os.scandir", "os.mkdir", "os.rename", "os.remove"})
# 解释器导入模块时打开的文件，不是业务 IO。
_IMPORT_SUFFIXES = (".py", ".pyc", ".pyi", ".pyd", ".so", ".pth")
_REPORT_ENV = "EVENT_LOOP_IO_REPORT"
_PRIVATE_LOOP_THREAD = "asyncio-portal"


@dataclass(frozen=True)
class Violation:
    """一条违规：``entry`` 是最内层 app 协程帧，``site`` 是最内层 app 调用点（跳过 storage/ 与 sink 端口）。"""

    category: str
    thread: str
    entry: str
    site: str


class _Ledger:
    """违规的收集点：按当前用例分桶，用例结束并入会话清单。

    审计钩子与 SQL 监听可能在任意线程触发，``list.append`` 在 GIL 下原子，不另加锁。
    用例之外（收集、会话级夹具）发生的违规记在 ``<session>`` 名下。
    """

    _OUTSIDE = "<session>"

    def __init__(self) -> None:
        self.current = self._OUTSIDE
        self.by_test: dict[str, list[Violation]] = {}

    def record(self, violation: Violation) -> None:
        self.by_test.setdefault(self.current, []).append(violation)

    def total(self) -> int:
        return sum(len(items) for items in self.by_test.values())

    def aggregate(self) -> Counter[tuple[str, str, str, str]]:
        """按（入口, 调用点, 类别, 线程名）计数；线程名里的序号归一，免得同一条路径按线程编号散开。"""
        counts: Counter[tuple[str, str, str, str]] = Counter()
        for items in self.by_test.values():
            for v in items:
                counts[(v.entry, v.site, v.category, re.sub(r"\d+", "N", v.thread))] += 1
        return counts


_ledger = _Ledger()


def _app_location(frame: FrameType) -> str:
    return f"{frame.f_code.co_filename[len(_APP_DIR) :]}:{frame.f_code.co_name}:{frame.f_lineno}"


def _check(category: str, start: FrameType | None) -> None:
    """若当前线程在跑事件循环且栈上有 app 协程，记一条违规。先判循环再走栈，非循环线程几乎零开销。"""
    try:
        asyncio.get_running_loop()
    except RuntimeError:
        return
    if threading.current_thread().name.startswith(_PRIVATE_LOOP_THREAD):
        return
    site: str | None = None
    entry: str | None = None
    frame = start
    while frame is not None:
        filename = frame.f_code.co_filename
        if filename.startswith(_APP_DIR):
            if site is None and not filename.startswith(_STORAGE_DIR) and filename != _EVENT_SINK_FILE:
                site = _app_location(frame)
            if frame.f_code.co_flags & _ASYNC_FLAGS:
                entry = _app_location(frame)
                break
        elif site is None and filename.startswith("<frozen importlib"):
            return  # app 函数内的延迟导入
        elif filename.startswith(_TESTS_DIR) and filename not in _INFRASTRUCTURE:
            return  # 测试替身发起的 IO
        frame = frame.f_back
    if entry is None:
        return
    _ledger.record(
        Violation(category=category, thread=threading.current_thread().name, entry=entry, site=site or entry)
    )


def _on_cursor_execute(*_args: object) -> None:
    _check("sql", sys._getframe(1))


def _on_audit(name: str, args: tuple[object, ...]) -> None:
    if name not in _IO_EVENTS:
        return
    if name == "open":
        target = args[0]
        if isinstance(target, int):
            return  # 按 fd 打开，已在别处 open 过
        if os.fsdecode(target).endswith(_IMPORT_SUFFIXES):  # type: ignore[arg-type]
            return
    _check(f"io:{name}", sys._getframe(1))


def _guarded_side_channel(original: Callable[[event_sink_module.EventSink], event_sink_module.EventSink]):
    """包住 sink 端口的唯一包装点 ``_side_channel``：不论谁、以何种导入方式调 ``set_event_sink``
    （lifespan 或 conftest、模块级或函数内 ``from ... import``），注入的每个 sink 都经过这里。"""

    def wrap(sink: event_sink_module.EventSink) -> event_sink_module.EventSink:
        def checked(workflow_event: object) -> object:
            _check("event_sink", sys._getframe(1))
            return sink(workflow_event)  # type: ignore[arg-type]

        return original(checked)

    return wrap


def _install() -> None:
    event.listen(Engine, "before_cursor_execute", _on_cursor_execute)
    sys.addaudithook(_on_audit)  # 无法移除：此后整个 pytest 进程都带着它
    event_sink_module._side_channel = _guarded_side_channel(event_sink_module._side_channel)  # type: ignore[assignment]


_install()


@pytest.hookimpl(hookwrapper=True)
def pytest_runtest_protocol(item: pytest.Item) -> Generator[None, None, None]:
    """把用例的 setup / call / teardown 期间的违规归到这个用例名下。"""
    _ledger.current = item.nodeid
    yield
    _ledger.current = _Ledger._OUTSIDE


@pytest.hookimpl(wrapper=True)
def pytest_runtest_teardown(item: pytest.Item) -> Generator[None, None, None]:
    """全部 teardown 跑完后判定：这个用例期间有违规就让它失败（报在 teardown 阶段）。"""
    result = yield
    violations = _ledger.by_test.get(item.nodeid, [])
    if violations:
        lines = sorted({f"{v.entry} → {v.site} [{v.category}] @{v.thread}" for v in violations})
        pytest.fail(
            f"app 协程在事件循环线程上做了 {len(violations)} 次同步 IO 或交出了事件：\n" + "\n".join(lines),
            pytrace=False,
        )
    return result


def pytest_terminal_summary(terminalreporter: pytest.TerminalReporter) -> None:
    counts = _ledger.aggregate()
    if not counts:
        terminalreporter.write_sep("=", "event loop IO guard: 无违规")
        _write_report(counts)
        return
    terminalreporter.write_sep(
        "=", f"event loop IO guard: {_ledger.total()} 条违规，涉及 {len(_ledger.by_test)} 个用例"
    )
    by_entry: dict[str, Counter[tuple[str, str, str]]] = {}
    for (entry, site, category, thread), n in counts.items():
        by_entry.setdefault(entry, Counter())[(site, category, thread)] += n
    for entry, sites in sorted(by_entry.items(), key=lambda kv: -sum(kv[1].values())):
        terminalreporter.write_line(f"{sum(sites.values()):6d}  {entry}")
        for (site, category, thread), n in sites.most_common():
            terminalreporter.write_line(f"{n:10d}  → {site}  [{category}] @{thread}")
    _write_report(counts)


def _write_report(counts: Counter[tuple[str, str, str, str]]) -> None:
    target = os.environ.get(_REPORT_ENV)
    if not target:
        return
    report = {
        "total": _ledger.total(),
        "aggregate": [
            {"entry": entry, "site": site, "category": category, "thread": thread, "count": n}
            for (entry, site, category, thread), n in counts.most_common()
        ],
        "by_test": {nodeid: [asdict(v) for v in items] for nodeid, items in _ledger.by_test.items()},
    }
    Path(target).write_text(json.dumps(report, ensure_ascii=False, indent=1), encoding="utf-8")
