"""提议开出的会话：提议方那一回合被撤回后不再向它汇报；委派子会话与仍在上下文里的提议照常。

潜在缺陷：撤回了 ``start_session`` 所在回合，提议方仍收到汇报并被要求「接着做它解锁的步骤」。
"""

from __future__ import annotations

from types import SimpleNamespace

import pytest

from app.core.orchestration import reporting
from app.core.orchestration.reporting import DerivedReport
from app.models.session.session_extra import SessionStart


def _session(*, started: SessionStart | None, deriver: int | None = None):
    return SimpleNamespace(deriver_session_id=deriver, extra=SimpleNamespace(started_by=started))


@pytest.mark.parametrize(("visible", "withdrawn"), [(True, False), (False, True)])
def test_a_proposal_whose_turn_was_withdrawn_no_longer_reports(monkeypatch, visible, withdrawn) -> None:
    seen: list[tuple[int, str]] = []

    def call_in_context(session_id: int, call_id: str) -> bool:
        seen.append((session_id, call_id))
        return visible

    monkeypatch.setattr(reporting, "ContextStore", lambda: SimpleNamespace(call_in_context=call_in_context))
    started = SessionStart(session_id=3, tool_call_id="call-propose", source_title="提议方")

    assert DerivedReport._proposal_withdrawn(_session(started=started)) is withdrawn
    assert seen == [(3, "call-propose")]


def test_sessions_not_opened_by_a_proposal_are_unaffected(monkeypatch) -> None:
    monkeypatch.setattr(reporting, "ContextStore", lambda: pytest.fail("no lookup expected"))
    assert DerivedReport._proposal_withdrawn(_session(started=None, deriver=3)) is False
    assert DerivedReport._proposal_withdrawn(_session(started=None)) is False
