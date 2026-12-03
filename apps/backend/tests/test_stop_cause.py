"""停止原因（``StopCause``）给模型的那句话，以及停止信号的原因怎样传到工具。

潜在缺陷：用户停下的调用被说成故障或「the user or the run」；上游收回被说成用户停止；点名停止的原因被
Session 停止信号盖掉；让位被落成用户停止；弱原因覆盖强原因。
"""

from __future__ import annotations

import threading

import pytest

from app.core.workflow.cancel.run_cancellation_registry import (
    RunCancellationRegistry,
    cancellation_registry,
)
from app.core.workflow.cancel.stop_cause import StopCause, StopPhase
from app.core.workflow.cancel.tool_call_cancellation_registry import (
    call_stop_cause,
    tool_call_cancellation_registry,
)
from app.tools.tool_handler.terminal.command_conclusion import CommandConclusion
from app.tools.tool_handler.terminal.command_job import CommandJob


def test_user_stop_says_who_and_not_to_redo() -> None:
    text = StopCause.USER_STOPPED_CALL.describe(StopPhase.PARTIAL)
    assert text.startswith("the user stopped this call; it was stopped partway")
    assert text.endswith("Do not redo it unless the user asks.")


def test_agent_and_upstream_stops_carry_no_user_follow_up() -> None:
    assert StopCause.AGENT_STOPPED.describe(StopPhase.PARTIAL).startswith("you stopped it;")
    recalled = StopCause.DERIVER_RECALLED.describe(StopPhase.IN_FLIGHT)
    assert "your deriver withdrew this work" in recalled and "user" not in recalled


@pytest.mark.parametrize(
    ("reason", "cause"),
    [
        ("user", StopCause.USER_STOPPED_SESSION),
        ("parent", StopCause.DERIVER_RECALLED),
        ("yielded", StopCause.USER_MESSAGE_ELSEWHERE),
    ],
)
def test_session_signal_maps_to_its_stop_cause(reason, cause) -> None:
    assert StopCause.of_session(reason) is cause


def test_named_stop_wins_over_the_session_signal() -> None:
    session_id, call_id = 9_300_001, "call-named"
    try:
        cancellation_registry.request_cancel(session_id, "user")
        assert call_stop_cause(session_id, call_id) is StopCause.USER_STOPPED_SESSION
        tool_call_cancellation_registry.mark_cancelled(session_id, call_id, StopCause.USER_MESSAGE)
        assert call_stop_cause(session_id, call_id) is StopCause.USER_MESSAGE
    finally:
        cancellation_registry.consume(session_id)
        tool_call_cancellation_registry.clear(session_id, call_id)
    assert call_stop_cause(session_id, call_id) is None


def test_session_reasons_only_get_stronger() -> None:
    registry = RunCancellationRegistry()
    registry.request_cancel(1, "yielded")
    registry.request_cancel(1, "user")
    assert registry.reason(1) == "user"
    registry.request_cancel(1, "yielded")
    assert registry.reason(1) == "user"
    registry.request_cancel(1, "parent")
    registry.request_cancel(1, "user")
    assert registry.reason(1) == "parent"


def test_cancelled_conclusion_carries_the_first_stop_cause() -> None:
    woken = threading.Event()

    def work() -> CommandConclusion:
        assert woken.wait(2)
        return CommandConclusion("cancelled", "[cancelled]\n")

    job = CommandJob.start_in_thread(work, wake=woken.set, name="stop-cause-test")
    job.stop(StopCause.USER_STOPPED_CALL)
    job.stop(StopCause.AGENT_STOPPED)
    conclusion = job.wait(2)
    assert conclusion is not None
    assert conclusion.stop_cause is StopCause.USER_STOPPED_CALL
    assert StopCause.USER_STOPPED_CALL.describe(StopPhase.PARTIAL) in conclusion.to_observation().content


def test_conclusions_that_were_not_stopped_stay_as_they_are() -> None:
    finished = CommandConclusion("exited", "[exit_code=0]\nok")
    assert finished.stopped(StopCause.USER_STOPPED_CALL) is finished
    assert finished.to_observation().content == finished.content
