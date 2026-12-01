"""后台看板是工作副本里工具 part 与登记表活条目的纯函数。

覆盖收尾中、活条目先于占位写入、截取与冷热一致。
"""

from dataclasses import replace

import pytest

from app.assistant_transport.service.conversation_state_service import (
    ConversationStateService,
)
from app.assistant_transport.state.conversation_state_background import (
    project_background_tasks,
    project_subtasks,
    validate_background_tasks,
)
from app.core.events import ToolCallStatusChangedEvent
from app.core.tool.placeholder_settlement import cancel_placeholders
from app.models.message_context.message_metadata.tool_message_metadata import (
    BackgroundWork,
    ToolMessageMetadata,
)
from app.models.message_context.session_context import SessionContextRecord
from app.service import depends
from app.tools.tool_handler.terminal.command_results import command_results
from tests.command_job_fakes import FakeCommandJob

pytestmark = pytest.mark.usefixtures("empty_tool_registry")

_START = "2026-01-01T00:00:00+00:00"


def _work(label: str, *, started_at: str = _START, ended_at: str | None = None) -> BackgroundWork:
    return BackgroundWork(run_id=1, label=label, started_at=started_at, ended_at=ended_at)


def _part(call_id: str, status: str, work: BackgroundWork | None = None) -> dict[str, object]:
    part: dict[str, object] = {
        "presentation": "activity",
        "type": "tool-call",
        "toolCallId": call_id,
        "toolName": "execute_terminal",
        "status": status,
    }
    if work is not None:
        part["background"] = {
            "label": work.label,
            "startedAt": work.started_at,
            "endedAt": work.ended_at,
        }
    return part


def _messages(*parts: dict[str, object]) -> list[dict[str, object]]:
    return [
        {
            "id": "m1",
            "role": "assistant",
            "parts": list(parts),
            "turn": 1,
            "inherited": False,
            "outcome": None,
            "source": None,
            "clientMessageId": None,
        }
    ]


def test_live_entries_win_and_unsettled_placeholders_are_settling_not_dropped():
    done = _work("done", ended_at="2026-01-01T00:01:00+00:00")
    messages = _messages(
        _part("done", "completed", done),
        _part("live", "pending", _work("live")),
        # 结论已到、还没并入（或撤销已出队、结算没写完）：不猜结局，也不让条目消失。
        _part("in-transit", "pending", _work("in-transit")),
        _part("plain", "completed"),
    )
    entries = project_background_tasks(messages, {"live": _work("live")}, {}, frozenset())
    assert [(entry["toolCallId"], entry["status"]) for entry in entries] == [
        ("live", "running"),
        ("in-transit", "settling"),
        ("done", "completed"),
    ]
    assert entries[1]["endedAt"] is None
    assert entries[2]["endedAt"] == done.ended_at
    validate_background_tasks(entries)
    with pytest.raises(ValueError):
        validate_background_tasks([{**entries[0], "mode": "background"}])


def test_live_work_shows_before_its_placeholder_is_written():
    # 并行批次里占位行要等整批结束才写入：part 还是 running、没有记录，名字与开始时间取自登记表。
    entries = project_background_tasks(
        _messages(_part("call-bg", "running")), {"call-bg": _work("build")}, {}, frozenset()
    )
    assert entries == [
        {
            "toolCallId": "call-bg",
            "kind": "command",
            "turn": 1,
            "inherited": False,
            "label": "build",
            "status": "running",
            "startedAt": _START,
            "endedAt": None,
            "sessionId": None,
            "outstanding": None,
            "subtasks": None,
        }
    ]


def _delegation(call_id: str, child_id: int | None, title: str = "侧线审查员") -> dict[str, object]:
    part: dict[str, object] = {
        "presentation": "activity",
        "type": "tool-call",
        "toolCallId": call_id,
        "toolName": "delegate_task",
        "status": "completed" if child_id is not None else "failed",
    }
    if child_id is not None:
        part["displayData"] = {"kind": "delegation-result", "title": title, "child_session_id": child_id}
    return part


def test_derived_sessions_are_listed_with_commands_and_carry_no_status():
    """对齐 Claude Code：委派出去的子 Agent 与后台命令同列。它此刻怎样不在快照里，前端按 sessionId 读会话状态推送；
    没建成子会话的委派不算。"""
    done = _work("done", ended_at="2026-01-01T00:01:00+00:00")
    entries = project_background_tasks(
        _messages(
            _part("done", "completed", done),
            _delegation("call-child", 12),
            _part("live", "running"),
            _delegation("call-failed", None),
        ),
        {"live": _work("live")},
        {},
        frozenset(),
    )
    assert [(entry["toolCallId"], entry["kind"]) for entry in entries] == [
        ("live", "command"),
        ("call-child", "session"),
        ("done", "command"),
    ]
    child = entries[1]
    assert (child["label"], child["sessionId"], child["status"], child["startedAt"]) == ("侧线审查员", 12, None, None)
    assert child["subtasks"] == [] and child["outstanding"] is False and entries[0]["subtasks"] is None
    validate_background_tasks(entries)
    with pytest.raises(ValueError):
        validate_background_tasks([{**child, "status": "running"}])
    with pytest.raises(ValueError):
        validate_background_tasks([{**entries[0], "sessionId": 3}])


def test_a_child_agent_carries_the_running_work_of_its_whole_subtree():
    """对齐 Claude Code：子 Agent 名下的工作挂在它下面——它自己的命令、更深层还没了结的派生会话与它们的命令；
    每条命令带所属会话，前端按它单停。按直接子 Agent 分组，先会话（先序）后命令（按开始先后）。已了结的更深层
    会话不列（记录在它自己的时间线上）；子 Agent 是否没了结随条目带出（口径在 ``OutstandingWork``）。"""
    from types import SimpleNamespace

    tree = [
        SimpleNamespace(id=12, deriver_session_id=1, title="子A"),
        SimpleNamespace(id=13, deriver_session_id=12, title="孙A"),
        SimpleNamespace(id=14, deriver_session_id=13, title="曾孙A"),
        SimpleNamespace(id=15, deriver_session_id=12, title="孙B（已了结）"),
        SimpleNamespace(id=20, deriver_session_id=1, title="子B"),
    ]
    open_ids = frozenset({12, 13, 14})
    live = {
        12: {"c12": _work("子A的命令", started_at="2026-01-01T00:02:00+00:00")},
        14: {"c14": _work("曾孙的命令", started_at="2026-01-01T00:01:00+00:00")},
    }
    subtasks = project_subtasks(1, tree, live, open_ids)  # type: ignore[arg-type]
    assert subtasks == {
        12: [
            {"kind": "session", "toolCallId": None, "sessionId": 13, "label": "孙A", "startedAt": None},
            {"kind": "session", "toolCallId": None, "sessionId": 14, "label": "曾孙A", "startedAt": None},
            {"kind": "command", "toolCallId": "c14", "sessionId": 14, "label": "曾孙的命令",
             "startedAt": "2026-01-01T00:01:00+00:00"},
            {"kind": "command", "toolCallId": "c12", "sessionId": 12, "label": "子A的命令",
             "startedAt": "2026-01-01T00:02:00+00:00"},
        ],
    }
    entries = project_background_tasks(
        _messages(_delegation("call-a", 12, "子A"), _delegation("call-b", 20, "子B")), {}, subtasks, open_ids
    )
    assert entries[0]["subtasks"] == subtasks[12] and entries[0]["outstanding"] is True
    assert entries[1]["subtasks"] == [] and entries[1]["outstanding"] is False
    validate_background_tasks(entries)
    with pytest.raises(ValueError):
        validate_background_tasks([{**entries[0], "subtasks": [{**subtasks[12][2], "toolCallId": None}]}])


def test_active_work_is_ordered_by_start_and_history_keeps_latest_endings():
    parts = [_part("long", "completed", _work("long", ended_at="2026-01-01T01:00:00+00:00"))]
    parts.extend(
        _part(
            f"done-{i}", "completed", _work(f"done-{i}", ended_at=f"2026-01-01T00:{i:02d}:00+00:00")
        )
        for i in range(21)
    )
    live = {
        "late": _work("late", started_at="2026-01-01T00:05:00+00:00"),
        "early": _work("early", started_at="2026-01-01T00:01:00+00:00"),
    }
    parts.extend([_part("late", "running"), _part("early", "running")])
    entries = project_background_tasks(_messages(*parts), live, {}, frozenset())
    assert [entry["toolCallId"] for entry in entries] == [
        "early",
        "late",
        *(f"done-{i}" for i in range(2, 21)),
        "long",
    ]


def test_hot_projection_matches_cold_rebuild_through_cancellation(
    tmp_path,
    isolated_storage,
    monkeypatch,
):
    """登记即可见；撤销出队后先收尾中，结算后为取消，且与冷重建一致。"""
    workspace = depends.get_workspace_crud().create("ws", str(tmp_path))
    session = depends.get_session_crud().create(workspace.id, "session")
    run = depends.get_run_crud().create(session.id, "running")
    crud = depends.get_session_context_crud()
    crud.create(
        SessionContextRecord(
            session_id=session.id,
            run_id=run.id,
            sequence=1,
            include_in_context=True,
            message={
                "role": "assistant",
                "tool_calls": [
                    {
                        "id": "call-bg",
                        "type": "function",
                        "function": {"name": "execute_terminal", "arguments": "{}"},
                    }
                ],
            },
            turn=1,
        )
    )
    service = ConversationStateService()
    assert service.get_state(session.id)["background"]["tasks"] == []
    work = command_results.register(
        "call-bg",
        session_id=session.id,
        run_id=run.id,
        label="build",
        job=FakeCommandJob(),
    )
    service.refresh_background_results(session.id)
    assert [entry["status"] for entry in service.get_state(session.id)["background"]["tasks"]] == [
        "running"
    ]
    crud.create(
        SessionContextRecord(
            session_id=session.id,
            run_id=run.id,
            sequence=2,
            include_in_context=True,
            message={"role": "tool", "tool_call_id": "call-bg", "content": "placeholder"},
            metadata=ToolMessageMetadata(status="pending", background=work),
            turn=1,
        )
    )
    service.apply_planned(
        ToolCallStatusChangedEvent(
            session_id=session.id,
            run_id=run.id,
            tool_call_id="call-bg",
            result=ToolMessageMetadata(status="pending", background=work),
        )
    )
    hot = service.get_state(session.id)["background"]["tasks"]
    assert hot[0]["status"] == "running"
    service.republish_from_canonical(session.id)
    assert hot == service.get_state(session.id)["background"]["tasks"]

    command_results.withdraw_calls(session.id, ["call-bg"])
    service.refresh_background_results(session.id)
    assert service.get_state(session.id)["background"]["tasks"][0]["status"] == "settling"
    monkeypatch.setattr(
        depends.get_conversation_event_projector(),
        "process",
        service.apply_planned,
    )
    assert cancel_placeholders(session.id, ["call-bg"], "cancelled") == {
        session.id: frozenset({"call-bg"})
    }
    hot = service.get_state(session.id)["background"]["tasks"]
    assert hot[0]["status"] == "cancelled" and hot[0]["endedAt"] is not None
    service.republish_from_canonical(session.id)
    assert hot == service.get_state(session.id)["background"]["tasks"]


# 目的：看板由工具 part 派生，任何工具状态事件之后都要重算；潜在缺陷：只在事件带后台记录时才重算，
# 修补中断这类只带状态的事件让看板停在「收尾中」，直到下次整份重建。
def test_status_event_without_background_still_updates_the_board(tmp_path, isolated_storage):
    workspace = depends.get_workspace_crud().create("ws", str(tmp_path))
    session = depends.get_session_crud().create(workspace.id, "session")
    run = depends.get_run_crud().create(session.id, "running")
    crud = depends.get_session_context_crud()
    crud.create(
        SessionContextRecord(
            session_id=session.id,
            run_id=run.id,
            sequence=1,
            include_in_context=True,
            message={
                "role": "assistant",
                "tool_calls": [
                    {
                        "id": "call-bg",
                        "type": "function",
                        "function": {"name": "execute_terminal", "arguments": "{}"},
                    }
                ],
            },
            turn=1,
        )
    )
    work = command_results.register(
        "call-bg", session_id=session.id, run_id=run.id, label="build", job=FakeCommandJob()
    )
    crud.create(
        SessionContextRecord(
            session_id=session.id,
            run_id=run.id,
            sequence=2,
            include_in_context=True,
            message={"role": "tool", "tool_call_id": "call-bg", "content": "placeholder"},
            metadata=ToolMessageMetadata(status="pending", background=work),
            turn=1,
        )
    )
    service = ConversationStateService()
    assert service.get_state(session.id)["background"]["tasks"][0]["status"] == "running"
    command_results.withdraw_calls(session.id, ["call-bg"])
    service.refresh_background_results(session.id)
    assert service.get_state(session.id)["background"]["tasks"][0]["status"] == "settling"

    service.apply_planned(
        ToolCallStatusChangedEvent(
            session_id=session.id,
            run_id=run.id,
            tool_call_id="call-bg",
            result=ToolMessageMetadata(status="cancelled"),
        )
    )

    assert service.get_state(session.id)["background"]["tasks"][0]["status"] == "cancelled"


def test_withdrawn_rounds_are_not_listed(tmp_path, isolated_storage):
    """编辑撤回的轮次不进工作副本，看板自然不列；规则只在构造 part 时有一份。"""
    workspace = depends.get_workspace_crud().create("ws", str(tmp_path))
    session = depends.get_session_crud().create(workspace.id, "session")
    run = depends.get_run_crud().create(session.id, "completed")
    crud = depends.get_session_context_crud()
    assistant = SessionContextRecord(
        session_id=session.id,
        run_id=run.id,
        sequence=1,
        include_in_context=True,
        message={
            "role": "assistant",
            "tool_calls": [
                {
                    "id": "kept",
                    "type": "function",
                    "function": {"name": "execute_terminal", "arguments": "{}"},
                },
            ],
        },
        turn=1,
    )
    crud.create(assistant)
    placeholder = SessionContextRecord(
        session_id=session.id,
        run_id=run.id,
        sequence=2,
        include_in_context=True,
        message={"role": "tool", "tool_call_id": "kept", "content": "placeholder"},
        metadata=ToolMessageMetadata(
            status="completed", background=_work("kept", ended_at="2026-01-01T00:01:00+00:00")
        ),
        turn=1,
    )
    crud.create(placeholder)
    withdrawn_call = replace(
        assistant,
        sequence=3,
        include_in_context=False,
        project_to_transport=False,
        message={
            "role": "assistant",
            "tool_calls": [
                {
                    "id": "gone",
                    "type": "function",
                    "function": {"name": "execute_terminal", "arguments": "{}"},
                },
            ],
        },
    )
    crud.create(withdrawn_call)
    crud.create(
        replace(
            placeholder,
            sequence=4,
            include_in_context=False,
            project_to_transport=False,
            message={"role": "tool", "tool_call_id": "gone", "content": "placeholder"},
        )
    )
    entries = ConversationStateService().get_state(session.id)["background"]["tasks"]
    assert [entry["toolCallId"] for entry in entries] == ["kept"]
