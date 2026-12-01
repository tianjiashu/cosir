"""会话观测：Run 的状态迁移历史只在迁移命中时追加，观测结果按回合裁剪运行节点。"""

from datetime import UTC, datetime, timedelta

import pytest

from app.api.schemas.response.SessionObservationResponse import (
    ObservedMessageResponse,
    SessionObservationResponse,
)
from app.core.llm_provider.base.model_usage import ModelUsage
from app.models.message_context.message_metadata.assistant_message_metadata import (
    AssistantMessageMetadata,
)
from app.models.message_context.message_metadata.tool_message_metadata import ToolMessageMetadata
from app.models.message_context.message_metadata.user_message_metadata import UserMessageMetadata
from app.models.message_context.session_context import SessionContextRecord
from app.models.run.run_extra import RunExtra, RunStatusChange
from app.models.run.run_record import RunRecord
from app.models.run.run_status import RunStatus
from app.service.conversation.session_context_service import SessionContextService
from app.service.conversation.session_observation import SessionObservation
from app.storage.crud.run_crud import RunCrud
from app.storage.crud.session_crud import SessionCrud
from app.storage.crud.workspace_crud import WorkspaceCrud

_T0 = datetime(2026, 1, 1, tzinfo=UTC)


def _at(seconds: int) -> str:
    return (_T0 + timedelta(seconds=seconds)).isoformat()


@pytest.mark.usefixtures("isolated_storage")
def test_status_history_records_only_applied_transitions(tmp_path) -> None:
    workspace = WorkspaceCrud().create("observation", str(tmp_path))
    session = SessionCrud().create(workspace.id, "session")
    crud = RunCrud()
    run = crud.create(session.id, RunStatus.RUNNING.value)
    assert [c.status for c in run.extra.status_history] == ["running"]
    assert run.extra.status_history[0].at == run.created_at.isoformat()

    suspended = crud.update_status_if_in(run.id, "suspended", ("running",))
    assert suspended is not None
    # 来源状态不符：不改状态，也不留历史。
    assert crud.update_status_if_in(run.id, "suspended", ("running",)) is None
    crud.update_status_if_in(run.id, "running", ("suspended",))
    done = crud.update_status_if_in(run.id, "completed", ("running",), end_reason="end")

    assert done is not None
    history = crud.get(run.id).extra.status_history
    assert [(c.status, c.end_reason) for c in history] == [
        ("running", None),
        ("suspended", None),
        ("running", None),
        ("completed", "end"),
    ]
    assert history[-1].at == done.updated_at.isoformat()


@pytest.mark.usefixtures("isolated_storage")
def test_service_reads_title_and_run_nodes_from_storage(tmp_path) -> None:
    workspace = WorkspaceCrud().create("observation", str(tmp_path))
    session = SessionCrud().create(workspace.id, "排查登录失败")
    run = RunCrud().create(session.id, RunStatus.RUNNING.value)
    RunCrud().update_status_if_in(run.id, "completed", ("running",), end_reason="end")

    response = SessionObservationResponse.from_observation(
        SessionContextService().observe_session(session.id)
    )

    assert (response.session_title, response.last_turn) == ("排查登录失败", 0)
    assert [(c.status, c.latest) for c in response.runs[0].changes] == [
        ("running", False),
        ("completed", True),
    ]
    with pytest.raises(KeyError):
        SessionContextService().observe_session(session.id + 1)


def _run(run_id: int, changes: list[tuple[int, str]]) -> RunRecord:
    return RunRecord(
        id=run_id,
        session_id=1,
        status=changes[-1][1],
        created_at=_T0 + timedelta(seconds=changes[0][0]),
        updated_at=_T0 + timedelta(seconds=changes[-1][0]),
        extra=RunExtra(
            status_history=[RunStatusChange(at=_at(at), status=status) for at, status in changes]
        ),
    )


def _row(sequence: int, turn: int, at: int, message: dict, **fields) -> SessionContextRecord:
    return SessionContextRecord(
        session_id=1,
        run_id=fields.pop("run_id", 1),
        sequence=sequence,
        turn=turn,
        include_in_context=fields.pop("include_in_context", True),
        message=message,
        created_at=_at(at),
        updated_at=_at(at),
        **fields,
    )


def _user(kind: str, **metadata) -> UserMessageMetadata:
    return UserMessageMetadata.model_validate({"kind": kind, **metadata})


_CALL = {"id": "call_1", "type": "function", "function": {"name": "ask_user", "arguments": "{}"}}


def _rows() -> list[SessionContextRecord]:
    """一个 Run、两个回合：回合 1 发起提问后挂起，被开启回合 2 的输入唤醒。"""
    return [
        _row(1, 1, 1, {"role": "assistant", "content": "", "tool_calls": [_CALL]}),
        _row(
            2,
            1,
            2,
            {"role": "tool", "tool_call_id": "call_1", "content": "等待"},
            metadata=ToolMessageMetadata(status="cancelled"),
        ),
        _row(
            3,
            2,
            11,
            {"role": "user", "content": "<system_notice>…</system_notice>"},
            metadata=_user("notice", notices=[]),
            project_to_transport=False,
        ),
        _row(
            4,
            2,
            12,
            {"role": "assistant", "content": "被撤回"},
            include_in_context=False,
            project_to_transport=False,
        ),
    ]


_RUN_CHANGES = [(0, "running"), (3, "suspended"), (10, "running"), (20, "completed")]


def test_session_wide_observation_keeps_every_row_and_node() -> None:
    observation = SessionObservation.build("标题", _rows(), [_run(1, _RUN_CHANGES)], None)
    response = SessionObservationResponse.from_observation(observation)

    assert (response.session_title, response.last_turn) == ("标题", 2)
    assert [m.sequence for m in response.messages] == [1, 2, 3, 4]
    tool, notice, withdrawn = response.messages[1:]
    assert (tool.tool_name, tool.status) == ("ask_user", "cancelled")
    assert (notice.kind, notice.project_to_transport, notice.withdrawn) == ("notice", False, False)
    assert (withdrawn.include_in_context, withdrawn.withdrawn) == (False, True)
    assert [(c.previous_status, c.status) for c in response.runs[0].changes] == [
        (None, "running"),
        ("running", "suspended"),
        ("suspended", "running"),
        ("running", "completed"),
    ]


def test_turn_observation_clips_nodes_to_the_turn_window() -> None:
    runs = [_run(1, _RUN_CHANGES)]

    first = SessionObservation.build("标题", _rows(), runs, 1)
    assert [row.sequence for row in first.rows] == [1, 2]
    # Run 的第一个回合不设下界（「开始」早于第一行）；唤醒先于回合 2 的第一行，归在这里。
    assert [(c.previous_status, c.status) for c in first.runs[0].changes] == [
        (None, "running"),
        ("running", "suspended"),
        ("suspended", "running"),
    ]
    # 裁剪只动节点，工具名仍取自整个 Session。
    assert first.tool_names == {"call_1": "ask_user"}

    second = SessionObservation.build("标题", _rows(), runs, 2)
    assert second.last_turn == 2
    # 裁掉的上一个节点仍给出来源与时刻，前端据此算「运行了多久」。
    (end,) = second.runs[0].changes
    assert (end.previous_status, end.previous_at, end.status, end.latest) == (
        "running",
        _at(10),
        "completed",
        True,
    )


def test_inherited_turn_has_no_run() -> None:
    rows = [_row(1, 1, 1, {"role": "assistant", "content": "继承"}, run_id=None)]
    assert SessionObservation.build("标题", rows, [], 1).runs == []


def test_observed_response_carries_the_normalized_usage_of_its_request() -> None:
    """观测页按行给出这一次模型请求的归一用量（字段名 ``usage``）；没有用量的行为空。"""

    def observed(metadata: AssistantMessageMetadata) -> dict:
        record = SessionContextRecord(
            session_id=7,
            run_id=1,
            sequence=1,
            include_in_context=True,
            message={"role": "assistant", "content": "结论"},
            metadata=metadata,
            created_at=_at(0),
            updated_at=_at(0),
            turn=1,
        )
        return ObservedMessageResponse.from_record(record, {}).model_dump()

    usage = ModelUsage.of(
        input_tokens=100, output_tokens=5, cache_hit_tokens=40, cache_write_tokens=25
    )
    with_usage = observed(AssistantMessageMetadata(stop="end", finish_reason="stop", usage=usage))
    assert with_usage["usage"] == {
        "input_tokens": 100,
        "output_tokens": 5,
        "total_tokens": 105,
        "cache_hit_tokens": 40,
        "cache_write_tokens": 25,
        "cache_miss_tokens": 60,
        "reasoning_tokens": None,
    }
    assert "usage_metadata" not in with_usage
    assert observed(AssistantMessageMetadata(stop="end"))["usage"] is None
