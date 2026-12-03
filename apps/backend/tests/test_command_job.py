"""命令作业的一次性交付、线程取消与后台登记；终端前台编排由终端测试覆盖。"""

from __future__ import annotations

import threading
import time

from app.core.workflow.cancel.stop_cause import StopCause
from app.tools.tool_handler.terminal.command_conclusion import CommandConclusion
from app.tools.tool_handler.terminal.command_job import CommandJob
from app.tools.tool_handler.terminal.command_results import command_results
from tests.command_job_fakes import patch_enqueue


def test_start_in_thread_runs_work_off_thread_and_wakes_on_cancel() -> None:
    woken = threading.Event()

    def work() -> CommandConclusion:
        assert woken.wait(2)
        return CommandConclusion("cancelled", threading.current_thread().name)

    job = CommandJob.start_in_thread(work, wake=woken.set, name="job-test")
    assert job.wait(0.05) is None
    job.stop(StopCause.USER_STOPPED_CALL)
    conclusion = job.wait(2)
    assert conclusion is not None and conclusion.content == "job-test"
    assert conclusion.stop_cause is StopCause.USER_STOPPED_CALL


def test_job_delivers_once_and_late_subscribers_get_the_conclusion() -> None:
    seen: list[CommandConclusion] = []
    done = CommandConclusion("exited", "[exit_code=0]")
    gate = threading.Event()

    def work() -> CommandConclusion:
        gate.wait(2)
        return done

    job = CommandJob.start_in_thread(work, wake=lambda: None, name="job-once")
    job.on_done(seen.append)
    gate.set()
    assert job.wait(2) == done
    job.on_done(seen.append)
    assert seen == [done, done]


def test_failed_work_concludes_as_outcome_unknown() -> None:
    """作业异常与 worker 失联是同一种结局：命令可能已执行、输出拿不回来，没有第七种结局。"""
    def work() -> CommandConclusion:
        raise RuntimeError("boom")

    job = CommandJob.start_in_thread(work, wake=lambda: None, name="job-fail")
    conclusion = job.wait(2)
    assert conclusion is not None
    assert conclusion.end == "worker_failed"
    assert conclusion.content.startswith("[outcome_unknown]\n") and "boom" in conclusion.content


def test_background_registration_delivers_an_already_finished_job(monkeypatch) -> None:
    calls = []

    def enqueue(session_id, tool_call_id, conclusion):
        calls.append((session_id, tool_call_id, conclusion.content))

    patch_enqueue(monkeypatch, enqueue)
    job = CommandJob.start_in_thread(
        lambda: CommandConclusion("exited", "[exit_code=3]"), wake=lambda: None, name="job-done",
    )
    assert job.wait(2) is not None
    work = command_results.register("call-1", session_id=1, run_id=2, label="child", job=job)
    assert (work.label, work.run_id) == ("child", 2)
    # 结论已到：交给投递线程回投，不在登记方的线程上写库。
    deadline = time.monotonic() + 2
    while command_results.has_work(1):
        assert time.monotonic() < deadline
        time.sleep(0.01)
    assert calls == [(1, "call-1", "[exit_code=3]")]
