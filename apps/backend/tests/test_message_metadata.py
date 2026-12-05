"""角色 metadata 的存储边界与实时/冷重建一致性。"""

import pytest
from pydantic import ValidationError

from app.assistant_transport.projection.event_projection import plan_event
from app.assistant_transport.projection.snapshot_rebuild import (
    pair_tool_parts,
)
from app.core.events import ToolCallStatusChangedEvent
from app.models.message_context.message_metadata.base.message_metadata_base import MessageMetadata
from app.models.message_context.message_metadata.tool_message_metadata import (
    BackgroundWork,
    ToolMessageMetadata,
)
from app.models.message_context.session_context import SessionContextRecord


@pytest.mark.parametrize(
    ("message", "metadata"),
    [
        (
            {"role": "system", "content": "system"},
            {
                "prompt_sources": {
                    "reply_language": {"language": {"fingerprint": "fp"}}
                }
            },
        ),
        ({"role": "developer", "content": "policy"}, {}),
        ({"role": "user", "content": "internal notice"}, {"kind": "notice", "notices": []}),
        (
            {"role": "user", "content": "resolved text"},
            {"kind": "user_input", "presentation": {"text": "visible text"}},
        ),
        (
            {"role": "assistant", "content": "answer"},
            {
                "completion_id": "response-1",
                "model": "test",
                "stop": "end",
                "finish_reason": "stop",
                "usage": {
                    "input_tokens": 10,
                    "output_tokens": 2,
                    "total_tokens": 12,
                    "cache_hit_tokens": 4,
                    "cache_write_tokens": 3,
                    "cache_miss_tokens": 6,
                    "reasoning_tokens": None,
                },
            },
        ),
        # 厂商原值不受约束，归一值只能是五类之一。
        (
            {"role": "assistant", "content": "answer"},
            {"stop": "truncated", "finish_reason": "provider_custom"},
        ),
        (
            {"role": "tool", "tool_call_id": "call-1", "content": "private model result"},
            {
                "status": "running",
                "display_data": {"kind": "read-file-meta", "path": "a.txt"},
            },
        ),
    ],
)
def test_role_metadata_round_trip_without_polluting_sdk_message(message, metadata):
    record = SessionContextRecord(
        session_id=1,
        run_id=1,
        sequence=1,
        include_in_context=True,
        message=message,
        metadata=MessageMetadata.parse(message["role"], metadata),
        turn=1,
    )
    restored = SessionContextRecord._from_model(record._to_model())
    assert restored.message == message
    assert restored.message_id == record.message_id
    assert restored.metadata == record.metadata


@pytest.mark.parametrize(
    ("role", "metadata"),
    [
        ("tool", {}),
        ("user", {"status": "completed"}),
        ("assistant", {"kind": "user_input", "presentation": {"text": "wrong role"}}),
        ("system", {"usage": {}}),
        # 系统行必须带来源基准：漏掉就无法判断之后的配置变化。
        ("system", {}),
        ("user", {"user_input": {"text": "old wrapper"}}),
        ("tool", {"status": "completed", "status_hint": "obsolete"}),
        # 失败说明已删：旧的 ``error`` 键不再是工具结果的字段。
        ("tool", {"status": "failed", "error": "执行失败"}),
        # 用量只收归一后的形状，厂商字段名不进存储；归一的结束原因不收厂商原值。
        ("assistant", {"usage": {"prompt_tokens": 10, "completion_tokens": 2}}),
        ("assistant", {"stop": "stop"}),
    ],
)
def test_storage_boundary_rejects_role_mismatch_and_obsolete_shapes(role, metadata):
    with pytest.raises(ValidationError):
        MessageMetadata.parse(role, metadata)


def _running_state(part: dict) -> dict:
    """Run 1 运行中、只有一条助手消息承载 ``part`` 的最小 Session snapshot。"""

    return {
        "messages": [
            {
                "id": "assistant-1",
                "role": "assistant",
                "parts": [part],
                "turn": 1,
                "inherited": False,
                "outcome": None,
                "source": None,
                "clientMessageId": None,
            }
        ],
        "activity": {
            "modelActivity": None,
            "turn": None,
            "resumable": False,
            "status": "running",
            "endReason": None,
            "error": None,
            "usage": None,
            "contextWindowTotal": None,
            "startedAt": "2026-01-01T00:00:00+00:00",
            "launch": {"modelConfigId": None, "reasoningEffort": None},
        },
        "error": None,
    }


@pytest.mark.parametrize(
    "metadata",
    [
        ToolMessageMetadata(
            status="completed",
            display_data={
                "kind": "delegation-result",
                "child_session_id": 2,
                "role": "saved role",
            },
        ),
        ToolMessageMetadata(status="failed"),
        ToolMessageMetadata(status="cancelled", cancel_reason="已取消"),
    ],
)
def test_live_and_cold_tool_results_share_persisted_fields(metadata, monkeypatch):
    call = SessionContextRecord(
        session_id=1,
        run_id=1,
        sequence=1,
        include_in_context=True,
        message={
            "role": "assistant",
            "content": None,
            "tool_calls": [
                {
                    "id": "call-1",
                    "type": "function",
                    "function": {"name": "test", "arguments": "{}"},
                }
            ],
        },
        turn=1,
    )
    result = SessionContextRecord(
        session_id=1,
        run_id=1,
        sequence=2,
        include_in_context=True,
        message={"role": "tool", "tool_call_id": "call-1", "content": "model-only result"},
        metadata=metadata,
        turn=1,
    )
    initial = pair_tool_parts([call], {})["call-1"]
    initial["status"] = "running"
    # 结果带展示数据时取代旧值；不带时表示「不变」（``merged_onto``），旧值只可能来自已有结果行
    # （HITL / 后台占位），冷重建也会读到它，所以这里只在结果带展示数据时预置旧值。
    initial["displayData"] = (
        {"kind": "read-file-meta", "path": "old.txt"} if metadata.display_data else None
    )
    initial["cancelReason"] = "old reason"
    state = _running_state(initial)
    event = ToolCallStatusChangedEvent(
        session_id=1,
        run_id=1,
        tool_call_id="call-1",
        result=ToolMessageMetadata(
            status=metadata.status, cancel_reason=metadata.cancel_reason, display_data=metadata.display_data
        ),
    )
    for mutation in plan_event(event, state, {}):
        initial[mutation.path[-1]] = mutation.value
    restored = SessionContextRecord._from_model(result._to_model())
    cold = pair_tool_parts([call, restored], {})["call-1"]
    assert initial == cold
    assert "model-only result" not in str(cold)
    if metadata.display_data is not None:
        initial["displayData"]["mutated"] = True
        assert "mutated" not in metadata.display_data
        assert "mutated" not in cold["displayData"]


def test_final_tool_metadata_uses_authoritative_terminal_output():
    """终态 display_data 是完整执行事实；明确携带 output 时替换实时预览。"""
    part = {
        "presentation": "activity",
        "type": "tool-call",
        "toolCallId": "call-1",
        "status": "running",
        "displayData": {"kind": "terminal-result", "output": "full output"},
    }
    state = _running_state(part)
    event = ToolCallStatusChangedEvent(
        session_id=1,
        run_id=1,
        tool_call_id="call-1",
        result=ToolMessageMetadata(
            status="completed", display_data={"kind": "terminal-result", "output": "truncated"}
        ),
    )
    for mutation in plan_event(event, state, {}):
        part[mutation.path[-1]] = mutation.value
    assert part["status"] == "completed"
    assert part["displayData"]["output"] == "truncated"
    assert event.result.display_data["output"] == "truncated"


# 目的：结果行的更新规则全仓只此一处；潜在缺陷：只知道新状态的更新方（结算、作废）把卡片的展示数据与
# 后台记录一并清掉，或者沿用了旧的状态与取消原因。
def test_merged_onto_takes_new_status_and_keeps_previous_payload() -> None:
    work = BackgroundWork(run_id=1, label="build", started_at="t0")
    previous = ToolMessageMetadata(
        status="pending", display_data={"kind": "terminal-result"}, background=work
    )

    merged = ToolMessageMetadata(status="cancelled", cancel_reason="已取消").merged_onto(previous)

    assert merged == ToolMessageMetadata(
        status="cancelled",
        cancel_reason="已取消",
        display_data={"kind": "terminal-result"},
        background=work,
    )
