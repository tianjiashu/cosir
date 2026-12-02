"""事件循环 IO 守卫自身的判定口径（``tests/event_loop_io_guard.py``）：该记的记下、不该记的放过。

守卫只认「栈上有 app 协程」的 IO，所以这里把一段协程源码按 ``app/`` 下的文件名编译出来，冒充产品代码；
用完从守卫的账本里拿掉本用例的记录，不让它在 teardown 判失败。
"""

from __future__ import annotations

import asyncio
import threading
from pathlib import Path

import pytest
from sqlalchemy import create_engine, text

from tests import event_loop_io_guard as guard

# 冒充 app 模块的文件名：守卫按 ``co_filename`` 判定是不是 app 代码。
_FAKE_APP_FILE = str(Path(guard._APP_DIR) / "fake_guard_probe.py")

_SOURCE = '''
import asyncio

async def open_on_loop(path):
    open(path, "w").close()

async def open_in_thread(path):
    await asyncio.to_thread(lambda: open(path, "w").close())

async def sql_on_loop(engine, text):
    with engine.connect() as conn:
        conn.execute(text("select 1"))

async def call_helper(helper, path):
    helper(path)

async def emit_on_loop(sink, event):
    sink(event)
'''


def _probe() -> dict:
    namespace: dict = {}
    exec(compile(_SOURCE, _FAKE_APP_FILE, "exec"), namespace)  # noqa: S102 - 测试里编译固定源码
    return namespace


def _helper_opens(path: Path) -> None:
    """测试替身：app 协程调用它，IO 由它发起。"""
    open(path, "w").close()


@pytest.fixture
def recorded(request):
    """本用例记下的违规；用例结束前清掉，免得守卫在 teardown 判它失败。"""
    nodeid = request.node.nodeid

    def take() -> list[guard.Violation]:
        return guard._ledger.by_test.pop(nodeid, [])

    yield take
    guard._ledger.by_test.pop(nodeid, None)


async def test_io_in_an_app_coroutine_on_the_loop_is_recorded(tmp_path, recorded) -> None:
    await _probe()["open_on_loop"](tmp_path / "a")
    [violation] = recorded()
    assert violation.category == "io:open" and "fake_guard_probe.py:open_on_loop" in violation.entry


async def test_sql_in_an_app_coroutine_on_the_loop_is_recorded(recorded) -> None:
    engine = create_engine("sqlite://")
    await _probe()["sql_on_loop"](engine, text)
    assert {v.category for v in recorded()} == {"sql"}


async def test_io_moved_to_a_worker_thread_is_not_recorded(tmp_path, recorded) -> None:
    await _probe()["open_in_thread"](tmp_path / "a")
    assert recorded() == []


async def test_io_started_by_a_test_double_is_not_recorded(tmp_path, recorded) -> None:
    await _probe()["call_helper"](_helper_opens, tmp_path / "a")
    assert recorded() == []


async def test_handing_out_an_event_on_the_loop_is_recorded(recorded) -> None:
    from app.core.events import event_sink as sink_module

    sink = sink_module._side_channel(lambda _event: None)
    event = type("Event", (), {"type": "probe", "session_id": 0})()
    await _probe()["emit_on_loop"](sink, event)
    assert [v.category for v in recorded()] == ["event_sink"]


def test_a_private_portal_loop_is_not_guarded(tmp_path, recorded) -> None:
    """anyio 为同步代码开的私有循环（``asyncio-portal-*``）只服务那一次调用，阻塞它不牵连别人。"""
    probe = _probe()
    thread = threading.Thread(
        target=lambda: asyncio.run(probe["open_on_loop"](tmp_path / "a")), name="asyncio-portal-test"
    )
    thread.start()
    thread.join(5)
    assert recorded() == []
