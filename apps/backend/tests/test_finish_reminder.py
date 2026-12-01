"""停下时的提醒：只提醒委派子会话、只看派生会话、同一批只提醒一次（基准取上下文）。"""

from __future__ import annotations

from types import SimpleNamespace

import pytest

from app.core.workflow.notices import finish_reminder as module
from app.models.message_context.message_metadata.user_message_metadata import NoticeEntry
from app.models.session.session_kind import SessionType


class _Context:
    def __init__(self, latest: tuple[int | None, NoticeEntry] | None = None) -> None:
        self.latest = latest

    def latest_notice(self, notice_kind: str):
        assert notice_kind == "finish_reminder"
        return self.latest


def _rc(session_type: SessionType, run_id: int = 7, *, can_wait: bool = True) -> SimpleNamespace:
    admitted = frozenset({"wait_messages", "delegate_task"} if can_wait else {"delegate_task"})
    return SimpleNamespace(
        session=SimpleNamespace(id=1, session_type=session_type),
        run=SimpleNamespace(id=run_id),
        request_tools=lambda _context: SimpleNamespace(admitted=admitted),
    )


@pytest.fixture
def budget(monkeypatch) -> SimpleNamespace:
    """这个 Run 完成之后它会不会自己接着跑（自动续跑额度）。"""
    state = SimpleNamespace(exhausted=False)
    monkeypatch.setattr(
        module.AutoRunBudget, "read", classmethod(lambda _cls, _id: module.AutoRunBudget(exhausted=state.exhausted))
    )
    return state


@pytest.fixture
def derived(monkeypatch, budget) -> list[SimpleNamespace]:
    sessions: list[SimpleNamespace] = []
    monkeypatch.setattr(
        module.OutstandingWork, "of", classmethod(lambda _cls, _id: SimpleNamespace(sessions=tuple(sessions)))
    )
    return sessions


def _reminded(items: list[str], run_id: int | None = 7) -> tuple[int | None, NoticeEntry]:
    return run_id, NoticeEntry(notice_kind="finish_reminder", content="earlier", open_items=items)


def test_a_delegated_session_with_open_derived_sessions_is_reminded(derived) -> None:
    derived.extend([SimpleNamespace(id=12, title="孙B"), SimpleNamespace(id=11, title="孙A")])

    notice = module.finish_reminder(_rc(SessionType.DELEGATED), _Context())

    assert notice is not None and notice.notice_kind == "finish_reminder"
    assert notice.open_items == ["session:11", "session:12"]
    assert "孙B, 孙A" in notice.content and "wait_messages" in notice.content
    # 只汇报最后一条回复：不等时要把完整答复再写一遍，否则汇报只剩一句「好的」。
    assert "Only your last reply is reported" in notice.content
    assert "reply again with your complete answer" in notice.content


def test_no_reminder_when_wait_messages_is_not_admitted(derived) -> None:
    """子 Agent 配置没给 wait_messages（或被禁用）：唯一能做的就是结束，提醒只会白多一步。"""
    derived.append(SimpleNamespace(id=11, title="孙A"))
    assert module.finish_reminder(_rc(SessionType.DELEGATED, can_wait=False), _Context()) is None


@pytest.mark.parametrize("session_type", [SessionType.USER, SessionType.USER_FORK])
def test_sidebar_sessions_are_never_reminded(derived, session_type) -> None:
    """侧栏会话停下就是给用户的答复，结果到了会开新 Run。"""
    derived.append(SimpleNamespace(id=11, title="子A"))
    assert module.finish_reminder(_rc(session_type), _Context()) is None


def test_nothing_open_means_no_reminder(derived) -> None:
    assert module.finish_reminder(_rc(SessionType.DELEGATED), _Context()) is None


def test_the_same_sessions_are_reminded_once_per_run(derived) -> None:
    """听完提醒仍停下：照常完成，不来回拉扯。"""
    derived.append(SimpleNamespace(id=11, title="孙A"))
    assert module.finish_reminder(_rc(SessionType.DELEGATED), _Context(_reminded(["session:11"]))) is None


def test_a_new_run_or_a_changed_set_is_reminded_again(derived) -> None:
    derived.append(SimpleNamespace(id=11, title="孙A"))
    earlier_run = _Context(_reminded(["session:11"], run_id=6))
    assert module.finish_reminder(_rc(SessionType.DELEGATED), earlier_run) is not None

    derived.append(SimpleNamespace(id=13, title="孙C"))
    changed = _Context(_reminded(["session:11"]))
    assert module.finish_reminder(_rc(SessionType.DELEGATED), changed) is not None


def test_the_reminder_does_not_promise_another_run_when_the_budget_is_used_up(derived, budget) -> None:
    """不等就停下的后果按额度说：还有额度是中间结果、之后再跑；用完了是「已暂停」，由派生方决定。"""
    derived.append(SimpleNamespace(id=11, title="孙A"))
    assert "reported as interim, and you run again" in module.finish_reminder(_rc(SessionType.DELEGATED), _Context()).content
    budget.exhausted = True
    content = module.finish_reminder(_rc(SessionType.DELEGATED), _Context()).content
    assert "reported as paused" in content and "you run again" not in content
