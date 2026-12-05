"""后台结果登记表、结论投递与 ``wait_messages`` 判定。

终端服务本身不参与：条目由执行单元登记（这里直接调用 ``command_results``）。重启收尾见
``test_recover_after_restart.py`` 与 ``test_background_placeholders.py``。
"""

from __future__ import annotations

import threading
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
from types import SimpleNamespace
from typing import Any

import pytest

from app.core.tool.handler.wait_messages import WaitMessagesTool
from app.core.tool.placeholder_settlement import RUN_STOPPED_REASON, USER_CANCELLED_REASON
from app.core.tool.schemas import ToolExecutionContext
from app.core.workflow.cancel.run_cancellation_registry import cancellation_registry
from app.core.workflow.cancel.stop_cause import StopCause, StopPhase
from app.core.workflow.message_queue.session_message import BackgroundResultBody
from app.service import depends
from app.tools.tool_handler.terminal.background_result_delivery import BackgroundResultDelivery
from app.tools.tool_handler.terminal.command_conclusion import CommandConclusion
from app.tools.tool_handler.terminal.command_results import (
    CommandResultRegistry,
    command_results,
)
from tests.command_job_fakes import CANCELLED, DONE, FakeCommandJob, patch_enqueue
from tests.live_cold_support import registered


@pytest.fixture(autouse=True)
def _clean_entries():
    yield
    for session_id in {entry.session_id for entry in command_results._entries.values()}:
        command_results.drop_session(session_id)


# ── 登记表 ───────────────────────────────────────────────────────────────


@pytest.fixture
def delivered(monkeypatch: pytest.MonkeyPatch) -> list[tuple[int, str]]:
    """结论与单停回执都记成 ``(session_id, tool_call_id)``，回执另记在 ``receipts``。"""
    calls: list[tuple[int, str]] = []

    def enqueue(session_id: int, tool_call_id: str, conclusion: CommandConclusion) -> None:
        calls.append((session_id, tool_call_id))

    patch_enqueue(monkeypatch, enqueue)
    return calls


def _register(
    registry: CommandResultRegistry, tool_call_id: str, session_id: int, label: str, on_stop=None,
    *, job: FakeCommandJob | None = None,
) -> str:
    registry.register(
        tool_call_id, session_id=session_id, run_id=1, label=label,
        job=job or FakeCommandJob(on_stop),
    )
    return tool_call_id


def test_complete_is_pop_once_and_carries_the_call(delivered) -> None:
    registry = CommandResultRegistry()
    _register(registry, "call-a", 1, "terminal:a")
    assert registry.pending(1) == ["terminal:a"]
    assert registry.complete(1, "call-a", DONE) is True
    assert registry.complete(1, "call-a", DONE) is False
    assert registry.pending(1) == []
    assert delivered == [(1, "call-a")]


def test_has_work_covers_the_whole_session_and_results_still_being_written(monkeypatch) -> None:
    """后台工作属于 Session：更早 Run 登记的也算；结论已出队、还在写消息队列时同样算有事可做。"""
    entered, release = threading.Event(), threading.Event()

    def slow_deliver(*_args: object, **_kwargs: object) -> bool:
        entered.set()
        assert release.wait(5)
        return True

    patch_enqueue(monkeypatch, slow_deliver)
    registry = CommandResultRegistry()
    for call_id, run_id in (("call-old", 1), ("call-new", 2)):
        registry.register(
            call_id, session_id=1, run_id=run_id, label=call_id, job=FakeCommandJob(),
        )
    assert registry.pending(1) == ["call-old", "call-new"]
    assert registry.has_work(1) and not registry.has_work(2)

    registry.withdraw_calls(1, ["call-new"])
    worker = threading.Thread(
        target=registry.complete, args=(1, "call-old", DONE)
    )
    worker.start()
    assert entered.wait(5)
    assert registry.live_background(1) == {}
    assert registry.has_work(1)
    release.set()
    worker.join(5)
    assert not registry.has_work(1)


def test_duplicate_registration_is_rejected(delivered) -> None:
    registry = CommandResultRegistry()
    _register(registry, "call-a", 1, "a")
    with pytest.raises(ValueError):
        _register(registry, "call-a", 1, "b")
    assert registry.pending(1) == ["a"]


def test_close_cancels_everything_and_blocks_later_delivery(delivered) -> None:
    registry = CommandResultRegistry()
    cancelled: list[str] = []
    first = _register(registry, "call-a", 1, "a", lambda: cancelled.append("a"))
    _register(registry, "call-b", 2, "b", lambda: cancelled.append("b"))
    registry.close()
    assert sorted(cancelled) == ["a", "b"]
    assert registry.complete(1, first, DONE) is False
    late = _register(registry, "call-late", 1, "late")
    assert registry.pending(1) == []
    assert registry.complete(1, late, DONE) is False
    assert delivered == []
    registry.open()
    reopened = _register(registry, "call-c", 1, "c")
    assert registry.complete(1, reopened, DONE) is True


@pytest.mark.parametrize("user_cancel", [False, True], ids=["complete", "single_cancel"])
@pytest.mark.parametrize("delivery_fails", [False, True], ids=["written", "write_failed"])
def test_close_waits_for_in_flight_delivery(
    monkeypatch: pytest.MonkeyPatch, user_cancel: bool, delivery_fails: bool,
) -> None:
    """正常完成与单停都要等回执写完；写入失败也必须释放关闭等待。"""
    entered, release, finished = threading.Event(), threading.Event(), threading.Event()
    closing_started = threading.Event()

    def slow_deliver(*_args: object, **_kwargs: object) -> bool:
        entered.set()
        assert release.wait(5)
        finished.set()
        if delivery_fails:
            raise RuntimeError("receipt write failed")
        return True

    patch_enqueue(monkeypatch, slow_deliver)
    registry = CommandResultRegistry()
    cancelled: list[str] = []
    _register(registry, "call-a", 1, "a", lambda: cancelled.append("a"))

    def deliver() -> bool:
        if user_cancel:
            return registry.request_cancel(1, "call-a", StopCause.USER_STOPPED_CALL)
        return registry.complete(1, "call-a", DONE)

    def close() -> bool:
        closing_started.set()
        registry.close()
        return finished.is_set()

    with ThreadPoolExecutor(max_workers=2) as executor:
        deliverer = executor.submit(deliver)
        try:
            assert entered.wait(2)
            assert not registered(registry, 1, "call-a")
            assert not registry.complete(1, "call-a", DONE)
            assert not registry.request_cancel(1, "call-a", StopCause.USER_STOPPED_CALL)
            closer = executor.submit(close)
            assert closing_started.wait(2)
            with pytest.raises(TimeoutError):
                closer.result(timeout=0.2)
        finally:
            release.set()
        assert closer.result(timeout=2)
        # 单停的回执在投递线程上写，request_cancel 本身不碰写库；complete 写不进去时改投「结论丢失」，
        # 替身同样写不进去就返回 False，异常不抛给交出结论的一方。
        assert deliverer.result(timeout=2) is (user_cancel or not delivery_fails)
    assert cancelled == (["a"] if user_cancel else [])


def test_drop_session_runs_every_callback_even_when_one_fails(delivered) -> None:
    registry = CommandResultRegistry()
    called: list[str] = []

    def boom() -> None:
        called.append("boom")
        raise RuntimeError("cleanup failed")

    first = _register(registry, "call-a", 1, "a", boom)
    second = _register(registry, "call-b", 1, "b", lambda: called.append("b"))
    kept = _register(registry, "call-c", 2, "c", lambda: called.append("c"))
    registry.drop_session(1)
    assert sorted(called) == ["b", "boom"]
    assert registry.complete(1, first, DONE) is False
    assert registry.complete(1, second, DONE) is False
    assert registry.complete(2, kept, DONE) is True


# ── 结论投递 ─────────────────────────────────────────────────────────────


@pytest.fixture
def enqueued(monkeypatch: pytest.MonkeyPatch) -> list[tuple[int, Any]]:
    from app.session_runtime.session_runtime_space_registry import session_runtime_spaces

    calls: list[tuple[int, Any]] = []

    def enqueue(session_id: int, message: Any, **_kw: Any) -> int:
        if session_id == 404:
            raise KeyError(session_id)
        calls.append((session_id, message))
        return len(calls)

    def current_run(session_id: int) -> Any:
        if session_id == 404:
            raise KeyError(session_id)
        # 收件方正在运行：卡片随结论并入结算，这里不写库（空闲结算见 test_background_placeholders）。
        return SimpleNamespace(status="running")

    monkeypatch.setattr(session_runtime_spaces, "enqueue", enqueue)
    monkeypatch.setattr(depends, "get_session_service", lambda: SimpleNamespace(require_current_run=current_run))
    return calls


def test_deliver_enqueues_background_result(enqueued: list[tuple[int, Any]]) -> None:
    conclusion = CommandConclusion("exited", "[exit_code=0]\nok\n", display_data={"kind": "terminal-result"})
    assert BackgroundResultDelivery(5, "call-5").deliver(conclusion)
    [(session_id, message)] = enqueued
    assert session_id == 5
    assert isinstance(message.body, BackgroundResultBody)
    # 模型读到的是真实工具名，不是看板用的工作种类；正文与前台观察是同一段文字。
    assert message.body.tool_name == "execute_terminal"
    assert message.body.tool_call_id == "call-5"
    assert message.body.ended_at
    assert message.body.tool_result == conclusion.to_observation().content == "[exit_code=0]\nok\n"
    assert (message.body.placeholder_status, message.body.placeholder_cancel_reason) == ("completed", None)
    assert message.body.placeholder_display_data == {"kind": "terminal-result"}
    assert message.body.wake_scope() == "new_or_active"
    rendered, _ = message.body.render()
    assert 'tool_call_id="call-5"' in rendered["content"]


@pytest.mark.parametrize(
    ("cause", "hint"),
    [
        (StopCause.USER_STOPPED_CALL, USER_CANCELLED_REASON),
        (StopCause.USER_MESSAGE, USER_CANCELLED_REASON),
        (StopCause.AGENT_STOPPED, RUN_STOPPED_REASON),
    ],
)
def test_a_stopped_result_says_who_stopped_it_on_the_card_and_to_the_model(cause, hint) -> None:
    """单停的回执：卡片提示按停止原因写，模型读到的与前台被停下时同一段（停止说明 + 正文），唤醒范围 ``owed``。"""
    conclusion = CANCELLED.stopped(cause)
    body = conclusion.to_background_result("call-s")
    assert (body.placeholder_status, body.placeholder_cancel_reason) == ("cancelled", hint)
    assert body.wake_scope() == "owed"
    assert body.tool_result == conclusion.to_observation().content
    assert cause.describe(StopPhase.PARTIAL) in body.tool_result and body.tool_result.endswith(CANCELLED.content)


def test_complete_while_stopping_leaves_entry_for_drop(delivered) -> None:
    """停止期间到达的结论不投递、不出队：条目留给收尾的 ``drop_session``，结局记为撤销。"""
    registry = CommandResultRegistry()
    cancelled: list[str] = []
    _register(registry, "call-a", 6, "a", lambda: cancelled.append("a"))
    cancellation_registry.request_cancel(6, "user")
    try:
        assert registry.complete(1, "call-a", DONE) is False
        assert registry.pending(6) == ["a"]
        [dropped] = registry.recall_session(6)
    finally:
        cancellation_registry.consume(6)
    assert dropped == "call-a"
    assert cancelled == ["a"]
    assert registry.live_background(6) == {}
    assert delivered == []


def test_deliver_to_deleted_session_returns_false(enqueued: list[tuple[int, Any]], monkeypatch) -> None:
    """「Session 已删除」只在 ``complete`` 收敛：入队与单停回执取当前 Run 抛的 KeyError 都记录后返回 False。"""
    registry = CommandResultRegistry()
    _register(registry, "call-x", 404, "x")
    assert not registry.complete(404, "call-x", DONE)

    def missing(session_id: int, *_args: Any) -> None:
        raise KeyError(session_id)

    patch_enqueue(monkeypatch, missing)
    _register(registry, "call-y", 404, "y")
    assert not registry.complete(404, "call-y", CANCELLED)
    assert not registry.has_work(404)


# ── wait_messages ────────────────────────────────────────────────────────


@pytest.mark.usefixtures("isolated_storage")
def test_wait_messages_errors_when_idle_and_suspends_on_pending_entry(tmp_path: Path) -> None:
    workspace = depends.get_workspace_crud().create("ws", str(tmp_path))
    session = depends.get_session_crud().create(workspace.id, "session")
    context = ToolExecutionContext(
        session_id=session.id,
        workspace_id=workspace.id,
        workspace_root=tmp_path,
        step_id="step-1",
        run_id=1, turn=1,
    )
    tool = WaitMessagesTool()

    idle = tool.execute(context)
    assert idle.status == "error"
    assert not idle.suspend
    assert "nothing to wait for" in idle.content

    _register(command_results, "call-1", session.id, "terminal_command:term_1")
    waiting = tool.execute(context)
    assert waiting.suspend
    assert "terminal_command:term_1" in waiting.content


def test_wait_messages_description_mentions_terminal_work() -> None:
    description = WaitMessagesTool().description
    assert "terminal" in description
    assert "child agent" in description and "<agent_message" in description


# ── 前台 / 后台、取消与看板 ─────────────────────────────────────────────


def _register_foreground(
    registry: CommandResultRegistry, tool_call_id: str, calls: list[str],
    job: FakeCommandJob | None = None,
) -> threading.Event:
    detached = threading.Event()
    registry.register(
        tool_call_id, session_id=1, run_id=None, label="terminal_command:t",
        job=job or FakeCommandJob(lambda: calls.append("cancel")), detached=detached,
    )
    return detached


def test_foreground_settles_when_not_detached(delivered) -> None:
    registry = CommandResultRegistry()
    calls: list[str] = []
    _register_foreground(registry, "call-f", calls)
    assert registry.settle_foreground(1, "call-f") == "settled"
    assert registry.pending(1) == []
    assert delivered == [] and calls == []
    # 前台等待只是一次普通工具调用：不进看板，结束后也不留记录。
    assert registry.live_background(1) == {} and registry.foreground_calls(1) == []


def test_foreground_entries_only_surface_as_detachable_calls(delivered) -> None:
    registry = CommandResultRegistry()
    calls: list[str] = []
    _register_foreground(registry, "call-f", calls)
    _register(registry, "call-b", 1, "b")
    assert list(registry.live_background(1)) == ["call-b"]
    assert registry.foreground_calls(1) == ["call-f"]
    assert registered(registry, 1, "call-f") and not registered(registry, 2, "call-f")
    # 转到后台后离开前台列表，成为活后台工作；结束后登记表不保留历史。
    registry.detach(1, "call-f")
    assert registry.foreground_calls(1) == []
    assert list(registry.live_background(1)) == ["call-f", "call-b"]
    registry.complete(1, "call-f", DONE)
    assert list(registry.live_background(1)) == ["call-b"]


def test_cancelled_foreground_entries_leave_no_history(delivered) -> None:
    registry = CommandResultRegistry()
    calls: list[str] = []
    _register_foreground(registry, "call-f", calls)
    registry.withdraw_calls(1, ["call-f"])
    assert calls == ["cancel"] and registry.live_background(1) == {}


def test_detach_wins_over_a_later_foreground_settle(delivered) -> None:
    registry = CommandResultRegistry()
    calls: list[str] = []
    job = FakeCommandJob()
    detached = _register_foreground(registry, "call-f", calls, job)
    assert registry.detach(1, "call-f") == "detached"
    assert detached.is_set()
    # 等待线程随后结束：转后台已先到，结论由登记表在转后台时接过的订阅回投。
    assert registry.settle_foreground(1, "call-f") == "detached"
    job.finish(DONE)
    assert delivered == [(1, "call-f")]


def test_detach_after_the_conclusion_arrived_delivers_it_immediately(delivered) -> None:
    registry = CommandResultRegistry()
    job = FakeCommandJob()
    job.finish(DONE)
    _register_foreground(registry, "call-f", [], job)
    assert registry.detach(1, "call-f") == "detached"
    assert delivered == [(1, "call-f")]


def test_detach_only_applies_to_live_foreground_entries(delivered) -> None:
    registry = CommandResultRegistry()
    _register(registry, "call-b", 1, "b")
    assert registry.detach(1, "call-b") == "not_foreground"
    assert registry.detach(1, "call-missing") == "not_found"
    calls: list[str] = []
    _register_foreground(registry, "call-f", calls)
    registry.withdraw_calls(1, ["call-f"])
    assert registry.settle_foreground(1, "call-f") == "gone"


def test_user_stop_keeps_the_entry_until_the_job_concludes(delivered) -> None:
    """单停只停作业：条目留到作业带着取消结论收尾，回执随后投递；重复停止被拒。"""
    registry = CommandResultRegistry()
    job = FakeCommandJob(finish_on_stop=False)
    _register(registry, "call-b", 1, "b", job=job)
    assert registry.request_cancel(1, "call-b", StopCause.USER_STOPPED_CALL)
    assert job.stops == 1
    assert list(registry.live_background(1)) == ["call-b"]
    assert not registry.request_cancel(1, "call-b", StopCause.USER_STOPPED_CALL)
    job.finish(CANCELLED)
    assert delivered == [(1, "call-b")]
    assert registry.live_background(1) == {}


def test_live_background_excludes_finished_work(delivered) -> None:
    registry = CommandResultRegistry()
    for index in range(3):
        _register(registry, f"call-{index}", 1, f"l{index}")
        registry.complete(1, f"call-{index}", DONE)
    _register(registry, "call-live", 1, "live")
    assert list(registry.live_background(1)) == ["call-live"]


def test_recall_session_reports_dropped_background_entries(delivered) -> None:
    registry = CommandResultRegistry()
    _register(registry, "call-b", 1, "b")
    calls: list[str] = []
    _register_foreground(registry, "call-f", calls)
    dropped = registry.recall_session(1)
    assert dropped == {"call-b": None}


def test_listener_is_notified_off_the_caller_thread(delivered) -> None:
    import threading

    registry = CommandResultRegistry()
    seen: list[tuple[int, str]] = []
    notified = threading.Event()

    def listener(session_id: int) -> None:
        seen.append((session_id, threading.current_thread().name))
        notified.set()

    registry.set_listener(listener)
    _register(registry, "call-a", 7, "a")
    assert notified.wait(2)
    session_id, thread_name = seen[0]
    assert session_id == 7 and thread_name.startswith("background-notify")


def test_foreground_waits_contract() -> None:
    from app.assistant_transport.state.conversation_state_background import (
        validate_foreground_waits,
    )

    validate_foreground_waits(["call-a", "call-b"])
    for invalid in (None, [""], ["a", "a"], [1]):
        with pytest.raises(ValueError):
            validate_foreground_waits(invalid)


def test_single_stop_before_registration_is_taken_over_by_the_entry():
    """执行中、登记前就被点名停止的调用：登记时接过工具级信号，作业立即收到停止，之后的重复停止被拒。"""
    from app.core.workflow.cancel.tool_call_cancellation_registry import (
        tool_call_cancellation_registry,
    )

    registry = CommandResultRegistry()
    job = FakeCommandJob(finish_on_stop=False)
    try:
        # 没开始的调用不受理：没有人会消费这个信号。
        assert not registry.request_cancel(3, "early", StopCause.USER_STOPPED_CALL)
        tool_call_cancellation_registry.begin(3, "early")
        assert registry.request_cancel(3, "early", StopCause.USER_STOPPED_CALL)
        registry.register("early", session_id=3, run_id=5, label="build", job=job)
        assert job.stops == 1
        assert not registry.request_cancel(3, "early", StopCause.USER_STOPPED_CALL)
    finally:
        tool_call_cancellation_registry.clear(3, "early")
        registry.close()


# ── Run 取消与转后台的裁决 ───────────────────────────────────────────────


def test_run_cancel_after_detach_leaves_the_backgrounded_command_running(delivered) -> None:
    registry = CommandResultRegistry()
    job = FakeCommandJob(finish_on_stop=False)
    _register_foreground(registry, "call-f", [], job)
    assert registry.detach(1, "call-f") == "detached"
    assert registry.cancel_foreground(1, "call-f", StopCause.USER_STOPPED_SESSION) == "detached"
    assert job.stops == 0 and list(registry.live_background(1)) == ["call-f"]


def test_run_cancel_before_detach_stops_the_wait_and_refuses_detach(delivered) -> None:
    registry = CommandResultRegistry()
    job = FakeCommandJob(finish_on_stop=False)
    _register_foreground(registry, "call-f", [], job)
    assert registry.cancel_foreground(1, "call-f", StopCause.USER_STOPPED_SESSION) == "stopping"
    assert registry.cancel_foreground(1, "call-f", StopCause.USER_STOPPED_SESSION) == "stopping"
    assert job.stops == 1
    assert registry.detach(1, "call-f") == "not_foreground"
    assert registry.settle_foreground(1, "call-f") == "settled"
    assert registry.cancel_foreground(1, "call-f", StopCause.USER_STOPPED_SESSION) == "gone"


def test_registration_is_refused_while_the_session_is_recalled(delivered) -> None:
    registry = CommandResultRegistry()
    job = FakeCommandJob(finish_on_stop=False)
    cancellation_registry.request_cancel(8, "parent")
    try:
        assert registry.register("call-r", session_id=8, run_id=1, label="r", job=job) is None
    finally:
        cancellation_registry.consume(8)
    assert job.stops == 1 and not registry.has_work(8)


def test_drop_session_does_not_wait_for_the_job(delivered) -> None:
    """删除只撤销、不等作业收尾；收回要等它带着卡片终态收尾。"""
    registry = CommandResultRegistry()
    job = FakeCommandJob(finish_on_stop=False)
    _register(registry, "call-d", 1, "d", job=job)
    registry.drop_session(1)
    assert job.stops == 1 and not registry.has_work(1)
