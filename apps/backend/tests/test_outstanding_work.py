"""「派生 Session 没了结」的口径：Run 在活动、队列里的消息会让它再推进一次，或下游还有工作且下游回来时它会
自己接着跑（自动续跑额度没用完）。"""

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
    """被问的派生 Session（id 7）：当前 Run、名下有没有工作、它的 actor 会不会再推进、下游回来时会不会接着跑。"""
    state = SimpleNamespace(status="completed", below=False, space=True, advances=False, resumes=True)
    monkeypatch.setattr(
        module.service_depends,
        "get_session_service",
        lambda: SimpleNamespace(
            require_current_run=lambda _id: None if state.status is None else SimpleNamespace(status=state.status)
        ),
    )
    monkeypatch.setattr(OutstandingWork, "exists", classmethod(lambda _cls, _id: state.below))
    monkeypatch.setattr(
        module.AutoRunBudget,
        "read",
        classmethod(lambda _cls, _id: module.AutoRunBudget(exhausted=not state.resumes)),
    )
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


def test_work_below_a_session_that_will_not_resume_does_not_keep_it_open(facts) -> None:
    """额度用完（上一个 Run 失败、或连续自动 Run 到上限）：下游回来它也不会再跑、再汇报，它交过的是「已暂停」，
    等它的派生方不能再等它。但此刻就会推进的（主人的消息刚到）照样没了结。"""
    facts.below = True
    facts.resumes = False
    assert not OutstandingWork.session_open(7)
    facts.advances = True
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


def test_open_in_stops_climbing_at_a_session_that_will_not_resume(monkeypatch) -> None:
    """整棵树批量求值：没了结的会话让派生方链也没了结，但传到不会接着跑的会话为止——它已交「已暂停」。
    树：1 → 2 → 3，3 在跑；2 额度用完；看板根是 0。3 没了结（看板照常列它、可停），2 与 1 都了结了。"""
    tree = [
        SimpleNamespace(id=1, deriver_session_id=0),
        SimpleNamespace(id=2, deriver_session_id=1),
        SimpleNamespace(id=3, deriver_session_id=2),
    ]
    _batch_facts(monkeypatch, active={3}, exhausted={2})
    assert OutstandingWork.open_in(tree) == frozenset({3})
    _batch_facts(monkeypatch, active={3}, exhausted=set())
    assert OutstandingWork.open_in(tree) == frozenset({1, 2, 3})
    # 自己的后台命令同样受额度约束：结论回来它也不会接着跑。
    _batch_facts(monkeypatch, active=set(), exhausted={2}, commands={2})
    assert OutstandingWork.open_in(tree) == frozenset()


def _batch_facts(monkeypatch, *, active: set[int], exhausted: set[int], commands: set[int] = frozenset()) -> None:
    class _Db:
        def __enter__(self):
            return self

        def __exit__(self, *_):
            return False

    monkeypatch.setattr(module, "main_db_factory", lambda: _Db)
    monkeypatch.setattr(
        module.service_depends,
        "get_session_crud",
        lambda: SimpleNamespace(
            list_ids_with_current_run_status=lambda status, db: sorted(active) if status == "running" else []
        ),
    )
    monkeypatch.setattr(
        module, "SessionMessageCrud", lambda: SimpleNamespace(list_session_ids_with_pending=lambda db, kinds: [])
    )
    monkeypatch.setattr(
        module.AutoRunBudget,
        "read_many",
        classmethod(lambda _cls, ids: {i: module.AutoRunBudget(exhausted=i in exhausted) for i in ids}),
    )
    monkeypatch.setattr(
        module, "background_commands", lambda: SimpleNamespace(has_work=lambda session_id: session_id in commands)
    )
