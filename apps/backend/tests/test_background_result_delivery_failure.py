# ruff: noqa: F811 - 夹具从其他测试模块导入后作参数
"""后台结论写库失败时的收敛：出队之后结论只剩一份，写不进队列也不能让卡片永远「进行中」、等待方永远挂着。

真实主库与外部队列（``stored`` 夹具：一个已落定的 Run 和一张后台占位卡片），故障注入在
``SessionMessageQueue.put``——结论回投与派生汇报唯一的持久化点。
"""

import json
import sqlite3
import threading
import time
from types import SimpleNamespace

import pytest
from sqlalchemy.exc import OperationalError

from app.core.orchestration.reporting import DerivedReport
from app.service import depends
from app.storage import lock_retry
from app.tools.tool_handler.terminal.command_job import CommandConclusion, CommandJob
from app.tools.tool_handler.terminal.command_results import command_results
from tests.command_job_fakes import FakeCommandJob
from tests.test_background_placeholders import _metadata, stored  # noqa: F401


def _locked() -> OperationalError:
    return OperationalError("INSERT INTO session_messages", {}, sqlite3.OperationalError("database is locked"))


@pytest.fixture
def failing_put(monkeypatch):
    """让外部队列的前几次写入失败：``errors`` 依次抛出，用完后照常写入；``writers`` 记下每次写入所在的线程。"""
    monkeypatch.setattr(lock_retry.time, "sleep", lambda _s: None)
    queue = depends.get_session_message_queue()
    original = queue.put
    errors: list[Exception] = []
    writers: list[str] = []

    def put(*args, **kwargs):
        writers.append(threading.current_thread().name)
        if errors:
            raise errors.pop(0)
        return original(*args, **kwargs)

    monkeypatch.setattr(queue, "put", put)
    return SimpleNamespace(errors=errors, writers=writers)


def _results(session_id: int) -> list[dict]:
    return [
        json.loads(m.body.tool_result)
        for m in depends.get_session_message_queue().pending_nowait(session_id)
        if m.kind == "background_result"
    ]


def _register(stored, job) -> None:
    command_results.register("call-bg", session_id=stored.session_id, run_id=None, label="build", job=job)


def _wait_settled(session_id: int) -> None:
    deadline = time.monotonic() + 5
    while command_results.has_work(session_id):
        assert time.monotonic() < deadline, "delivery did not settle"
        time.sleep(0.01)


def test_a_locked_database_is_retried_until_the_result_lands(stored, failing_put) -> None:
    failing_put.errors.extend([_locked(), _locked()])
    _register(stored, FakeCommandJob())
    try:
        assert command_results.complete(stored.session_id, "call-bg", CommandConclusion({"exit_code": 0}))
    finally:
        command_results.drop_session(stored.session_id)
    assert _results(stored.session_id) == [{"exit_code": 0}]
    assert _metadata(stored, "call-bg").status == "completed"


def test_an_unwritable_result_is_replaced_by_a_lost_notice(stored, failing_put) -> None:
    """重试用完（或不是锁冲突）：改投「结论丢失」，卡片照常结算，等待方照常被唤醒。"""
    failing_put.errors.extend([_locked()] * 4)
    _register(stored, FakeCommandJob())
    try:
        assert command_results.complete(stored.session_id, "call-bg", CommandConclusion({"exit_code": 0}))
    finally:
        command_results.drop_session(stored.session_id)
    [result] = _results(stored.session_id)
    assert result["end_reason"] == "failed" and "could not be saved" in result["error"]
    assert _metadata(stored, "call-bg").status == "completed"
    assert not command_results.has_work(stored.session_id)


def test_other_errors_are_not_retried(stored, failing_put) -> None:
    failing_put.errors.extend([RuntimeError("disk I/O error")])
    _register(stored, FakeCommandJob())
    try:
        command_results.complete(stored.session_id, "call-bg", CommandConclusion({"exit_code": 0}))
    finally:
        command_results.drop_session(stored.session_id)
    # 只失败一次，没有重试原结论：第二次写入就是「结论丢失」。
    [result] = _results(stored.session_id)
    assert result["end_reason"] == "failed"


def test_a_result_that_cannot_be_written_at_all_still_releases_the_session(stored, failing_put) -> None:
    failing_put.errors.extend([RuntimeError("disk I/O error")] * 2)
    _register(stored, FakeCommandJob())
    try:
        assert not command_results.complete(stored.session_id, "call-bg", CommandConclusion({}))
    finally:
        command_results.drop_session(stored.session_id)
    assert _results(stored.session_id) == []
    assert not command_results.has_work(stored.session_id)
    assert _metadata(stored, "call-bg").status == "pending"  # 交给重启收尾


def test_a_finished_job_is_delivered_off_the_registering_thread(stored, failing_put) -> None:
    """结论已到时订阅（登记、转后台的 HTTP 请求）：写库与重试在投递线程上，不压在订阅方的线程上。"""
    job = CommandJob.start_in_thread(
        lambda: CommandConclusion({"exit_code": 0}), wake=lambda: None, name="done-job"
    )
    assert job.wait(2) is not None
    failing_put.errors.extend([_locked()])
    try:
        _register(stored, job)
        _wait_settled(stored.session_id)
    finally:
        command_results.drop_session(stored.session_id)
    assert _results(stored.session_id) == [{"exit_code": 0}]
    assert failing_put.writers and all(
        name.startswith("background-deliver") for name in failing_put.writers
    ), failing_put.writers


def test_a_derived_report_is_retried_when_the_database_is_locked(stored, failing_put) -> None:
    """派生汇报同理：落定点之外没人重投，派生方可能正挂在 ``wait_messages`` 上等它。"""
    failing_put.errors.extend([_locked(), _locked()])
    notice = DerivedReport._stopped_notice("the child", "its result", deriving_call_id=None)
    DerivedReport(deriver_id=stored.session_id, message=notice, settled=None, log_data={}).deliver()
    kinds = [m.kind for m in depends.get_session_message_queue().pending_nowait(stored.session_id)]
    assert kinds == [notice.kind]
    assert failing_put.errors == []


def test_only_lock_conflicts_are_retried(failing_put) -> None:
    attempts: list[int] = []

    def write() -> None:
        attempts.append(1)
        raise OperationalError("UPDATE", {}, sqlite3.OperationalError("no such table: x"))

    with pytest.raises(OperationalError):
        lock_retry.retry_when_locked(write, what="test", data={})
    assert len(attempts) == 1
