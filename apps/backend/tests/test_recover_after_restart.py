"""``RecoverService.recover_after_restart``：重启恢复各步按契约顺序执行、结果在步骤间传递。

各步自身的行为分别由 ``recover_orphaned_runs`` 与 ``test_background_placeholders`` 覆盖；
这里只验证编排。
"""

from __future__ import annotations

from types import SimpleNamespace
from typing import Any

import pytest

from app.service import recover_service as recover_module
from app.service.recover_service import RecoverService


def test_recover_after_restart_runs_steps_in_order(monkeypatch: pytest.MonkeyPatch) -> None:
    calls: list[tuple[str, Any]] = []
    recovered = [SimpleNamespace(id=11, session_id=1)]
    dispatch = {3, 5}

    service = RecoverService.__new__(RecoverService)
    monkeypatch.setattr(
        service, "recover_orphaned_runs", lambda: calls.append(("runs", None)) or recovered
    )
    monkeypatch.setattr(
        recover_module.service_depends,
        "get_session_service",
        lambda: SimpleNamespace(
            list_session_ids_to_dispatch=lambda: dispatch,
            get_session=lambda session_id: SimpleNamespace(id=session_id, deriver_session_id=None),
            existing_session_ids=lambda session_ids: session_ids,
        ),
    )
    monkeypatch.setattr(
        recover_module,
        "reclaim_orphan_scratch",
        lambda existing: calls.append(("scratch", existing({7}))),
    )
    monkeypatch.setattr(
        recover_module,
        "session_runtime_spaces",
        SimpleNamespace(get_or_create=lambda session_id: calls.append(("space", session_id))),
    )
    monkeypatch.setattr(
        recover_module,
        "expire_decisions_after_run",
        lambda session_id, hint: calls.append(("expire", (session_id, hint))) or {"call-ask": False},
    )
    monkeypatch.setattr(
        service,
        "interrupt_placeholders",
        lambda session_ids: calls.append(("interrupt", session_ids)) or {2: frozenset({"call-bg"})},
    )
    monkeypatch.setattr(
        recover_module,
        "settle_queued_results",
        lambda session_id: calls.append(("settle_queued", session_id)),
    )
    monkeypatch.setattr(
        service,
        "notify_interrupted",
        lambda interrupted, started: calls.append(
            ("notify", ({k: set(v) for k, v in interrupted.items()}, started))
        ),
    )
    # 批准后开跑的调用要在推到「已中断」之前认出来，之后就看不出它执行过。
    monkeypatch.setattr(
        recover_module.service_depends,
        "get_session_context_service",
        lambda: SimpleNamespace(
            claimed_decisions=lambda session_id: calls.append(("started", session_id)) or ["call-run"]
        ),
    )
    service.recover_after_restart()

    steps = [name for name, _ in calls]
    assert steps[0] == "runs"
    assert sorted(arg for name, arg in calls if name == "space") == [3, 5]
    # 被收敛的 Run 留下的提问在结算其余占位之前作废，标「已中断」；挂起的 Run（这里的 3、5）不动。
    # 结论已在队列里的占位不推到「已中断」：推完其余占位后，按结论结算队列里有结论的 Session。
    assert steps[-7:] == ["expire", "started", "interrupt", "settle_queued", "settle_queued", "notify", "scratch"]
    assert [arg for name, arg in calls if name == "settle_queued"] == [3, 5]
    # 临时目录对账放最后，用会话服务筛出仍存在的会话。
    assert dict(calls)["scratch"] == {7}
    assert dict(calls)["expire"] == (1, "已中断")
    # 通知集合 = 被收敛的 Run 所属 Session ∪ 它们的派生方（这里没有）∪ 结算了占位的 Session；
    # 每条通知带上它结束的调用（作废的提问、推到已中断的占位）。
    assert dict(calls)["notify"] == ({1: {"call-ask"}, 2: {"call-bg"}}, {1: ["call-run"]})
