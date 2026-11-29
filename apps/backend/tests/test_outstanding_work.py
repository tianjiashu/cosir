"""「派生 Session 没了结」的口径：Run 在活动、下游还有工作，或队列里的消息会让它再推进一次。"""

from __future__ import annotations

from types import SimpleNamespace

import pytest

from app.core.orchestration import outstanding_work as module
from app.core.orchestration.outstanding_work import OutstandingWork
from app.core.session_actor import SessionActor
from app.core.workflow.dispatch_policy import Deliver, StartRun, Stay, Wake
from app.core.workflow.message_queue.session_message import RunLaunch
from app.session_runtime import session_runtime_space_registry as registry_module


@pytest.fixture
def facts(monkeypatch):
    """被问的派生 Session（id 7）：当前 Run、名下有没有工作、它的 actor 会不会再推进。"""
    state = SimpleNamespace(status="completed", below=False, space=True, advances=False)
    monkeypatch.setattr(
        module.service_depends,
        "get_session_service",
        lambda: SimpleNamespace(
            require_current_run=lambda _id: None if state.status is None else SimpleNamespace(status=state.status)
        ),
    )
    monkeypatch.setattr(OutstandingWork, "exists", classmethod(lambda _cls, _id: state.below))
    monkeypatch.setattr(
        registry_module.session_runtime_spaces,
        "get",
        lambda _id: SimpleNamespace(actor=SimpleNamespace(would_advance=lambda: state.advances))
        if state.space
        else None,
    )
    return state


@pytest.mark.parametrize("status", ["running", "suspended"])
def test_an_active_run_is_open(facts, status) -> None:
    facts.status = status
    assert OutstandingWork.session_open(7)


def test_a_settled_run_with_work_below_is_open(facts) -> None:
    facts.below = True
    assert OutstandingWork.session_open(7)


def test_a_settled_run_whose_queue_will_advance_is_open(facts) -> None:
    """下级的汇报刚投进来、它还没开出 Run：它马上会再跑、再汇报，删除或等待都要把它当没了结。"""
    facts.advances = True
    assert OutstandingWork.session_open(7)
    facts.status = None  # 委派刚投完任务说明、第一个 Run 还没开出：同一条规则。
    assert OutstandingWork.session_open(7)


def test_nothing_running_nothing_pending_is_settled(facts) -> None:
    assert not OutstandingWork.session_open(7)
    facts.space = False
    facts.advances = True  # 没有物化 space 就没有待推进的消息
    assert not OutstandingWork.session_open(7)


_LAUNCH = RunLaunch(model_config_id="test/m1")


@pytest.mark.parametrize(
    ("action", "expected"),
    [
        (StartRun(_LAUNCH, None), True),
        (Wake(), True),
        (Deliver([SimpleNamespace(id=1)]), True),
        (Deliver([]), False),
        # 额度用完扣下：要等主人开口，不算会推进。
        (Stay(held=True), False),
        (Stay(), False),
    ],
)
def test_would_advance_follows_the_dispatch_judgment(action, expected) -> None:
    """与推进共用 ``_judge``：判定的结局就是答案，不另抄规则。"""
    actor = SimpleNamespace(
        session_id=7,
        _queue=SimpleNamespace(pending_nowait=lambda _id: [SimpleNamespace(id=1)]),
        _judge=lambda _ids: (action, None, None),
    )
    assert SessionActor.would_advance(actor) is expected  # type: ignore[arg-type]


def test_an_empty_queue_never_advances() -> None:
    actor = SimpleNamespace(session_id=7, _queue=SimpleNamespace(pending_nowait=lambda _id: []))
    assert SessionActor.would_advance(actor) is False  # type: ignore[arg-type]
