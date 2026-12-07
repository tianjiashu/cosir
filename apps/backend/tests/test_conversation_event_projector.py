"""Conversation event 到 Transport snapshot projector 的回归测试。"""

from __future__ import annotations

import copy
from collections.abc import Callable
from datetime import UTC, datetime
from typing import Any

import pytest

from app.assistant_transport.projection.event_projection import plan_event
from app.assistant_transport.projection.user_input_projection import build_presentation_parts
from app.assistant_transport.service.conversation_event_projector import (
    ConversationEventProjector,
)
from app.assistant_transport.state.conversation_state_snapshot import (
    ConversationStateSnapshot,
    empty_snapshot,
    validate_snapshot,
)
from app.assistant_transport.stream import TransportFrame
from app.core.events import (
    AssistantPartClosedEvent,
    AssistantTextDeltaEvent,
    RunInitializedEvent,
    RunResultUpdatedEvent,
    RunStatusChangedEvent,
    ToolCallCreatedEvent,
    ToolCallStatusChangedEvent,
)
from app.core.tool.execute.tool_terminal_projection import terminal_event
from app.core.tool.schemas import ToolObservation
from app.core.workflow.execution_state.run_usage_stats import RunUsageStats
from app.models.message_context.message_metadata.tool_message_metadata import ToolMessageMetadata
from app.models.message_context.message_metadata.user_message_metadata import (
    InputImage,
    UserInputPresentation,
)
from app.models.run.run_status import RunStatus
from tests.transport_fixtures import consumed, queue_user_input

# RunInitializedEvent 的 created_at 由领域侧从 Run 记录填入；测试给固定值。
_RUN_CREATED_AT = datetime(2026, 1, 1, tzinfo=UTC)


class InMemorySnapshotService:
    """测试用 snapshot owner，复用生产 mutation 语义但不触碰 SQLite。"""

    def __init__(self) -> None:
        self.states: dict[int, ConversationStateSnapshot] = {}

    def get_state(self, session_id: int) -> ConversationStateSnapshot:
        state = self.states.setdefault(session_id, empty_snapshot())
        return copy.deepcopy(state)

    def refresh_ancestor_boards(self, _session_id: int) -> None:
        """单测只投影一个 Session，没有上级看板。"""

    def apply_planned(self, event: object) -> TransportFrame:
        """按生产口径投影一条事件：由事件自带 ``plan`` 产出 mutation 后落回进程内状态。"""

        session_id = event.session_id
        state = self.get_state(session_id)
        mutations = tuple(plan_event(event, copy.deepcopy(state), {}))
        for mutation in mutations:
            mutation.apply_to(state)
        validate_snapshot(state)
        self.states[session_id] = copy.deepcopy(state)
        return TransportFrame(session_id=session_id, kind="mutation", mutations=mutations)


@pytest.fixture
def projector() -> tuple[ConversationEventProjector, InMemorySnapshotService]:
    snapshots = InMemorySnapshotService()
    return ConversationEventProjector(snapshots), snapshots


def _init_run(
    projector: ConversationEventProjector, context_window_total: int | None = None
) -> None:
    """只建立 Run 骨架；消息由用户输入投影追加。"""

    projector.process(
        RunInitializedEvent(
            created_at=_RUN_CREATED_AT,
            session_id=1,
            run_id=1,
            context_window_total=context_window_total,
        )
    )


def _append_user_input(
    projector: ConversationEventProjector, session_id: int = 1, run_id: int = 1
) -> None:
    """追加一条已消费用户输入，生成 user 消息与其后的 assistant 占位。

    生产口径：先投影排队消息，再发只带消息身份的消费事件（消息身份取 Run 号，便于断言）。
    """

    _consume(projector, run_id, UserInputPresentation(text="你好"), session_id, run_id)


def _consume(
    projector: ConversationEventProjector,
    message_id: int,
    presentation: UserInputPresentation,
    session_id: int = 1,
    run_id: int = 1,
) -> object:
    owner = projector._state_service
    queue_user_input(
        owner.states.setdefault(session_id, empty_snapshot()), message_id, presentation
    )
    return projector.process(consumed(session_id, run_id, message_id, presentation))


def _start(projector: ConversationEventProjector, context_window_total: int | None = None) -> None:
    """建立 Run 并消费首条用户输入：之后 ``messages[1]`` 即 assistant 气泡。"""

    _init_run(projector, context_window_total)
    _append_user_input(projector)


def _messages(state: ConversationStateSnapshot, turn: int) -> list[dict[str, Any]]:
    """某回合的消息（夹具里每个 Run 一个回合，回合号与消息身份、Run 号相同）。"""
    return [message for message in state["messages"] if message["turn"] == turn]


def _run(state: ConversationStateSnapshot, turn: int) -> dict[str, Any]:
    """回合 ``turn`` 所属 Run 的生命周期视图：已有结局且不是当前回合就读结局，否则读当前活动。"""
    activity = state["activity"]
    reply = next((m for m in state["messages"] if m["id"] == f"assistant-turn-{turn}"), None)
    if (
        reply is not None
        and reply["outcome"] is not None
        and (activity is None or activity["turn"] != turn)
    ):
        return dict(reply["outcome"])
    assert activity is not None, f"回合 {turn} 既没有结局也不属于当前活动"
    return dict(activity)


def test_run_initialized_and_user_input(
    projector: tuple[ConversationEventProjector, InMemorySnapshotService],
) -> None:
    event_projector, snapshots = projector
    _init_run(event_projector)
    assert _messages(snapshots.states[1], 1) == []
    _append_user_input(event_projector)
    state = snapshots.states[1]
    # 并入输入就推进当前活动的可见回合；Run 由调度 actor 直接以 running 创建，没有待认领态。
    assert state["activity"]["turn"] == 1
    assert state["activity"]["status"] == "running"
    assert [(m["id"], m["role"], m["turn"], m["outcome"]) for m in state["messages"]] == [
        ("1", "user", 1, None),
        ("assistant-turn-1", "assistant", 1, None),
    ]
    assert state["messages"][0]["parts"][0]["text"] == "你好"
    assert state["messages"][1]["parts"] == []


def test_delegation_status_event_projects_display_data_to_target_tool(
    projector: tuple[ConversationEventProjector, InMemorySnapshotService],
) -> None:
    event_projector, snapshots = projector
    _start(event_projector)
    event_projector.process(
        ToolCallCreatedEvent(
            session_id=1,
            run_id=1,
            turn=1,
            tool_call_id="delegate-1",
            tool_name="delegate_task",
        )
    )
    event = ToolCallStatusChangedEvent(
        session_id=1,
        run_id=1,
        tool_call_id="delegate-1",
        result=ToolMessageMetadata(
            status="completed",
            display_data={
                "kind": "delegation-result",
                "child_agent_id": "delegate_reviewer",
                "child_session_id": 22,
                "title": "审查前端",
                "role": "Reviewer",
                "status": "running",
            },
        ),
    )

    change = event_projector.process(event)
    part = _messages(snapshots.states[1], 1)[1]["parts"][0]

    assert change is not None
    assert part["displayData"] == {
        "kind": "delegation-result",
        "child_agent_id": "delegate_reviewer",
        "child_session_id": 22,
        "title": "审查前端",
        "role": "Reviewer",
        "status": "running",
    }


def test_user_input_projects_capsule_text_and_image_parts(
    projector: tuple[ConversationEventProjector, InMemorySnapshotService],
) -> None:
    event_projector, snapshots = projector
    _init_run(event_projector)
    image_id = "a" * 64
    text = '请看 <ref path="src/a.py" lines="1-2" /> 和这张图'
    _consume(
        event_projector,
        1,
        UserInputPresentation(
            text=text,
            images=[InputImage(name=f"{image_id}.png", source="/originals/x.png", width=4, height=3)],
        ),
    )

    # 胶囊指针留在正文文本里，图片在正文之后按发送顺序投影为 locator。
    assert _messages(snapshots.states[1], 1)[0]["parts"] == [
        {"type": "text", "text": text, "status": "completed"},
        {"type": "image", "image": f"cosir-attachment://{image_id}"},
    ]


def test_user_input_supports_image_only_and_duplicate_event(
    projector: tuple[ConversationEventProjector, InMemorySnapshotService],
) -> None:
    event_projector, snapshots = projector
    _init_run(event_projector)
    image_id = "b" * 64
    presentation = UserInputPresentation(
        text="",
        images=[InputImage(name=f"{image_id}.png", source="/originals/x.png", width=4, height=3)],
    )
    queue_user_input(snapshots.states[1], 1, presentation)
    event = consumed(1, 1, 1, presentation)

    first = event_projector.process(event)
    # 消费投影按消息身份幂等：重复投递不再改快照。
    second = event_projector.process(event)

    assert first.mutations
    assert second.mutations == ()
    assert _messages(snapshots.states[1], 1)[0]["parts"] == [
        {"type": "image", "image": f"cosir-attachment://{image_id}"}
    ]


def test_build_presentation_parts_keeps_capsules_in_text_and_images_after() -> None:
    image_id = "a" * 64
    text = '前文 <file path="/tmp/a.md" /> 后文'

    parts = build_presentation_parts(
        UserInputPresentation(
            text=text,
            images=[InputImage(name=f"{image_id}.png", source="/originals/x.png", width=4, height=3)],
        )
    )

    assert parts == [
        {"type": "text", "text": text, "status": "completed"},
        {"type": "image", "image": f"cosir-attachment://{image_id}"},
    ]


def test_assistant_text_and_reasoning_parts(
    projector: tuple[ConversationEventProjector, InMemorySnapshotService],
) -> None:
    event_projector, snapshots = projector
    _start(event_projector)
    from app.core.events import ModelActivityEvent

    event_projector.process(
        ModelActivityEvent(session_id=1, run_id=1, step_id="step-1", phase="reasoning")
    )
    event_projector.process(
        AssistantTextDeltaEvent(
            source_sequence=1, session_id=1, run_id=1, turn=1, part="text", delta="答案"
        )
    )
    parts = _messages(snapshots.states[1], 1)[1]["parts"]
    assert [part["type"] for part in parts] == ["text"]
    assert parts[0]["text"] == "答案"


def test_cancelled_run_resume_status_is_projected(
    projector: tuple[ConversationEventProjector, InMemorySnapshotService],
) -> None:
    """续跑恢复（cancelled -> running）必须被投影，否则 snapshot 会永久停在终态。"""

    event_projector, snapshots = projector
    _start(event_projector)
    event_projector.process(
        RunStatusChangedEvent(
            changed_at=datetime(2026, 1, 1, 0, 0, 1, tzinfo=UTC),
            session_id=1,
            run_id=1,
            status=RunStatus.CANCELLED,
            end_reason="user_cancelled",
        )
    )
    assert _run(snapshots.states[1], 1)["status"] == "cancelled"

    event_projector.process(
        RunStatusChangedEvent(
            changed_at=datetime(2026, 1, 1, 0, 0, 1, tzinfo=UTC),
            session_id=1,
            run_id=1,
            status=RunStatus.RUNNING,
        )
    )

    resumed = _run(snapshots.states[1], 1)
    assert resumed["status"] == "running"
    assert resumed["endReason"] is None


def test_completed_run_rejects_reviving_status_event() -> None:
    """completed 不可逆：迟到事件不能把已结束的 Run 拉回 active。

    failed 可经 ``RunTransition.RESUME`` 合法续跑，不在此列。
    """

    snapshots = InMemorySnapshotService()
    event_projector = ConversationEventProjector(snapshots)
    _start(event_projector)
    event_projector.process(
        RunStatusChangedEvent(
            changed_at=datetime(2026, 1, 1, 0, 0, 1, tzinfo=UTC),
            session_id=1,
            run_id=1,
            status=RunStatus.COMPLETED,
        )
    )
    event_projector.process(
        RunStatusChangedEvent(
            changed_at=datetime(2026, 1, 1, 0, 0, 1, tzinfo=UTC),
            session_id=1,
            run_id=1,
            status=RunStatus.RUNNING,
        )
    )

    assert _run(snapshots.states[1], 1)["status"] == "completed"


def test_tool_part_is_created_after_run_resume(
    projector: tuple[ConversationEventProjector, InMemorySnapshotService],
) -> None:
    """回归：取消后续跑时，新的 tool-call 创建事件必须落成 part 并被状态事件正常迁移。"""

    event_projector, snapshots = projector
    _start(event_projector)
    event_projector.process(
        RunStatusChangedEvent(
            changed_at=datetime(2026, 1, 1, 0, 0, 1, tzinfo=UTC),
            session_id=1,
            run_id=1,
            status=RunStatus.CANCELLED,
            end_reason="user_cancelled",
        )
    )
    event_projector.process(
        RunStatusChangedEvent(
            changed_at=datetime(2026, 1, 1, 0, 0, 1, tzinfo=UTC),
            session_id=1,
            run_id=1,
            status=RunStatus.RUNNING,
        )
    )

    event_projector.process(
        ToolCallCreatedEvent(
            session_id=1, run_id=1, turn=1, tool_call_id="call-9", tool_name="read_file"
        )
    )
    event_projector.process(
        ToolCallStatusChangedEvent(
            session_id=1,
            run_id=1,
            tool_call_id="call-9",
            result=ToolMessageMetadata(status="running"),
        )
    )

    parts = _messages(snapshots.states[1], 1)[1]["parts"]
    assert [part["toolCallId"] for part in parts] == ["call-9"]
    assert parts[0]["status"] == "running"


def test_tool_status_change_without_part_is_skipped(
    projector: tuple[ConversationEventProjector, InMemorySnapshotService],
    caplog: pytest.LogCaptureFixture,
) -> None:
    """part 缺失属于展示事实不完整：跳过投影并记 warning，不得中断整个 Run。"""

    event_projector, snapshots = projector
    _start(event_projector)

    with caplog.at_level("WARNING"):
        change = event_projector.process(
            ToolCallStatusChangedEvent(
                session_id=1,
                run_id=1,
                tool_call_id="missing-call",
                result=ToolMessageMetadata(status="running"),
            )
        )

    assert change is not None
    assert change.mutations == ()
    assert _messages(snapshots.states[1], 1)[1]["parts"] == []
    assert "tool_call_part_missing_for_status_change" in {
        record.message for record in caplog.records
    }


def test_run_status_usage_is_projected(
    projector: tuple[ConversationEventProjector, InMemorySnapshotService],
) -> None:
    event_projector, snapshots = projector
    _start(event_projector, context_window_total=100)
    event_projector.process(
        RunStatusChangedEvent(
            changed_at=datetime(2026, 1, 1, 0, 0, 1, tzinfo=UTC),
            session_id=1,
            run_id=1,
            status=RunStatus.RUNNING,
        )
    )
    event_projector.process(
        RunStatusChangedEvent(
            changed_at=datetime(2026, 1, 1, 0, 0, 1, tzinfo=UTC),
            session_id=1,
            run_id=1,
            status=RunStatus.COMPLETED,
            usage_stats=RunUsageStats(input_tokens=10, output_tokens=4, total_tokens=14),
        )
    )
    state = snapshots.states[1]
    assert _run(state, 1)["usage"]["total_tokens"] == 14
    assert state["activity"]["turn"] == 1
    assert _run(state, 1)["contextWindowTotal"] == 100
    assert _run(state, 1)["status"] == "completed"


def test_terminal_usage_is_projected(
    projector: tuple[ConversationEventProjector, InMemorySnapshotService],
) -> None:
    event_projector, snapshots = projector
    _start(event_projector)
    event_projector.process(
        RunStatusChangedEvent(
            changed_at=datetime(2026, 1, 1, 0, 0, 1, tzinfo=UTC),
            session_id=1,
            run_id=1,
            status=RunStatus.RUNNING,
        )
    )
    event_projector.process(
        RunStatusChangedEvent(
            changed_at=datetime(2026, 1, 1, 0, 0, 1, tzinfo=UTC),
            session_id=1,
            run_id=1,
            status=RunStatus.COMPLETED,
            usage_stats=RunUsageStats(input_tokens=100, output_tokens=50, total_tokens=150),
        )
    )
    assert _run(snapshots.states[1], 1)["usage"]["total_tokens"] == 150


def test_new_run_clears_previous_run_usage(
    projector: tuple[ConversationEventProjector, InMemorySnapshotService],
) -> None:
    event_projector, snapshots = projector
    _start(event_projector, context_window_total=100)
    event_projector.process(
        RunStatusChangedEvent(
            changed_at=datetime(2026, 1, 1, 0, 0, 1, tzinfo=UTC),
            session_id=1,
            run_id=1,
            status=RunStatus.RUNNING,
        )
    )
    event_projector.process(
        RunStatusChangedEvent(
            changed_at=datetime(2026, 1, 1, 0, 0, 1, tzinfo=UTC),
            session_id=1,
            run_id=1,
            status=RunStatus.COMPLETED,
            usage_stats=RunUsageStats(input_tokens=10, output_tokens=4, total_tokens=14),
        )
    )
    event_projector.process(RunInitializedEvent(created_at=_RUN_CREATED_AT, session_id=1, run_id=2))
    state = snapshots.states[1]
    assert _run(state, 1)["usage"]["total_tokens"] == 14
    assert _run(state, 2)["usage"] is None
    # 上下文窗口只属于当前活动；旧 Run 的结局不带窗口上限。
    assert _run(state, 2)["contextWindowTotal"] is None
    assert "context_window_total" not in state


def test_structured_result_updates_completed_run_without_status_transition(
    projector: tuple[ConversationEventProjector, InMemorySnapshotService],
) -> None:
    """支线失败原因和用量可在 completed 后更新，已有主线状态保持不变。"""

    event_projector, snapshots = projector
    _start(event_projector)
    event_projector.process(
        RunStatusChangedEvent(
            changed_at=datetime(2026, 1, 1, 0, 0, 1, tzinfo=UTC),
            session_id=1,
            run_id=1,
            status=RunStatus.RUNNING,
        )
    )
    event_projector.process(
        RunStatusChangedEvent(
            changed_at=datetime(2026, 1, 1, 0, 0, 1, tzinfo=UTC),
            session_id=1,
            run_id=1,
            status=RunStatus.COMPLETED,
        )
    )
    change = event_projector.process(
        RunResultUpdatedEvent(
            session_id=1,
            run_id=1,
            end_reason="structured_output_failed",
            usage_stats=RunUsageStats(input_tokens=4, output_tokens=2, total_tokens=6),
        )
    )
    assert change is not None and change.mutations
    assert snapshots.states[1]["activity"]["endReason"] == "structured_output_failed"
    assert _run(snapshots.states[1], 1)["status"] == "completed"
    assert _run(snapshots.states[1], 1)["endReason"] == "structured_output_failed"
    assert _run(snapshots.states[1], 1)["usage"]["total_tokens"] == 6


def test_unknown_run_event_raises_and_is_not_projected(
    projector: tuple[ConversationEventProjector, InMemorySnapshotService],
) -> None:
    """事件引用的 Run 既不是当前活动、也没有已写出的结局时丢弃（留痕），不写入任何 mutation。"""

    event_projector, snapshots = projector
    change = event_projector.process(
        RunStatusChangedEvent(
            changed_at=datetime(2026, 1, 1, 0, 0, 1, tzinfo=UTC),
            session_id=1,
            run_id=404,
            status=RunStatus.COMPLETED,
            usage_stats=RunUsageStats(input_tokens=1, output_tokens=1, total_tokens=2),
        )
    )
    assert change is not None and change.mutations == ()
    assert snapshots.states.get(1, empty_snapshot()) == empty_snapshot()


def test_model_chunk_event_becomes_assistant_transport_update() -> None:
    """验证 model chunk → event → mutation frame 的闭环。"""

    snapshots = InMemorySnapshotService()
    event_projector = ConversationEventProjector(snapshots)
    _start(event_projector)
    event = AssistantTextDeltaEvent(
        source_sequence=1, session_id=1, run_id=1, turn=1, part="text", delta="你好"
    )
    change = event_projector.process(event)
    assert change is not None and change.mutations


def _assert_reapply_changes_nothing(
    event_projector: ConversationEventProjector,
    snapshots: InMemorySnapshotService,
    factory: Callable[[], object],
) -> None:
    """同一业务事实用新 event_id 再投一次后，快照必须与首次完全一致。

    这证明该事件的 ``plan`` 自幂等：去重窗口淘汰后即使重复投递漏网，也不会改坏快照。

    """

    event_projector.process(factory())
    before = copy.deepcopy(snapshots.states[1])
    event_projector.process(factory())
    assert snapshots.states[1] == before


def test_idempotent_run_and_message_events_reapply_without_changing_snapshot(
    projector: tuple[ConversationEventProjector, InMemorySnapshotService],
) -> None:
    """run / message / usage 级事件的 ``plan`` 自幂等：重复投递不会改变快照。"""

    event_projector, snapshots = projector
    _start(event_projector)
    event_projector.process(
        AssistantTextDeltaEvent(
            source_sequence=1, session_id=1, run_id=1, turn=1, part="text", delta="你好"
        )
    )
    _assert_reapply_changes_nothing(
        event_projector,
        snapshots,
        lambda: RunInitializedEvent(created_at=_RUN_CREATED_AT, session_id=1, run_id=1),
    )
    _assert_reapply_changes_nothing(
        event_projector,
        snapshots,
        lambda: consumed(1, 1, 1, UserInputPresentation(text="你好")),
    )
    _assert_reapply_changes_nothing(
        event_projector,
        snapshots,
        lambda: RunStatusChangedEvent(
            changed_at=datetime(2026, 1, 1, 0, 0, 1, tzinfo=UTC),
            session_id=1,
            run_id=1,
            status=RunStatus.RUNNING,
        ),
    )
    _assert_reapply_changes_nothing(
        event_projector,
        snapshots,
        lambda: AssistantPartClosedEvent(
            source_sequence=1, session_id=1, run_id=1, turn=1, part="text"
        ),
    )


def test_idempotent_tool_events_reapply_without_changing_snapshot(
    projector: tuple[ConversationEventProjector, InMemorySnapshotService],
) -> None:
    """工具级事件的 ``plan`` 自带幂等（存在性检查 / seq 守卫 / 迁移矩阵）。"""

    event_projector, snapshots = projector
    _start(event_projector)
    _assert_reapply_changes_nothing(
        event_projector,
        snapshots,
        lambda: ToolCallCreatedEvent(
            session_id=1, run_id=1, turn=1, tool_call_id="t1", tool_name="read_file"
        ),
    )
    _assert_reapply_changes_nothing(
        event_projector,
        snapshots,
        lambda: ToolCallStatusChangedEvent(
            session_id=1,
            run_id=1,
            tool_call_id="t1",
            result=ToolMessageMetadata(status="running"),
        ),
    )
    # 终态由实时与结算两条路径各投一次（同经 ``terminal_event`` 构造），重放必须不改快照。
    _assert_reapply_changes_nothing(
        event_projector,
        snapshots,
        lambda: terminal_event(
            ToolObservation(
                tool_name="read_file",
                status="success",
                content="hello",
                display_data={"kind": "read-file-meta", "path": "a.txt"},
            ),
            session_id=1,
            run_id=1,
            step_id="step-1",
            tool_call_id="t1",
        ),
    )


# ---------------------------------------------------------------------------
# Session 视角：activity、消息级结局（outcome）与旧 Run 的迟到事件
# ---------------------------------------------------------------------------


def _finish(
    projector: ConversationEventProjector,
    run_id: int,
    status: RunStatus,
    total_tokens: int | None = None,
) -> None:
    usage = (
        None
        if total_tokens is None
        else RunUsageStats(input_tokens=1, output_tokens=1, total_tokens=total_tokens)
    )
    projector.process(
        RunStatusChangedEvent(
            changed_at=datetime(2026, 1, 1, 0, 0, 1, tzinfo=UTC),
            session_id=1,
            run_id=run_id,
            status=status,
            usage_stats=usage,
        )
    )


def test_empty_session_has_no_activity() -> None:
    """A3：Session 还没有任何 Run 时 activity 为 null。"""

    assert empty_snapshot()["activity"] is None


def test_activity_follows_latest_run(
    projector: tuple[ConversationEventProjector, InMemorySnapshotService],
) -> None:
    """A3：activity 是最新 Run 的摘要；新 Run 初始化后切换到它。"""

    event_projector, snapshots = projector
    _start(event_projector, context_window_total=100)
    _finish(event_projector, 1, RunStatus.COMPLETED, total_tokens=9)
    event_projector.process(
        RunInitializedEvent(
            created_at=_RUN_CREATED_AT, session_id=1, run_id=2, context_window_total=64
        )
    )

    activity = snapshots.states[1]["activity"]
    # 新 Run 还没有可见回合，也不可恢复；Run 身份不上 wire。
    assert (activity["turn"], activity["status"], activity["usage"]) == (None, "running", None)
    assert activity["resumable"] is False
    assert activity["contextWindowTotal"] == 64


def test_terminal_status_writes_outcome_on_last_assistant_message(
    projector: tuple[ConversationEventProjector, InMemorySnapshotService],
) -> None:
    """A2：同一 Run 里连续并入两条输入（立即发送）：两个回合各自保留回复，Run 终态时结局只写到
    最后一个可见回合（``activity.turn``）的回复上，user 消息不带。"""

    event_projector, snapshots = projector
    _start(event_projector, context_window_total=100)
    _consume(event_projector, 2, UserInputPresentation(text="追问"))
    assert [m["id"] for m in snapshots.states[1]["messages"]] == [
        "1",
        "assistant-turn-1",
        "2",
        "assistant-turn-2",
    ]
    assert all(m["outcome"] is None for m in snapshots.states[1]["messages"])

    _finish(event_projector, 1, RunStatus.COMPLETED, total_tokens=7)

    outcomes = [(m["id"], m["outcome"]) for m in snapshots.states[1]["messages"]]
    assert [message_id for message_id, outcome in outcomes if outcome is not None] == [
        "assistant-turn-2"
    ]
    outcome = snapshots.states[1]["messages"][-1]["outcome"]
    assert outcome["status"] == "completed"
    assert outcome["usage"]["total_tokens"] == 7
    # 窗口上限与用量同属这个 Run：取自它的 activity，不随后续 Run 变化。
    assert outcome["contextWindowTotal"] == 100


def test_resume_clears_outcome(
    projector: tuple[ConversationEventProjector, InMemorySnapshotService],
) -> None:
    """A2：取消后恢复（cancelled → running）清空结局，重新进入终态时再写。"""

    event_projector, snapshots = projector
    _start(event_projector)
    _finish(event_projector, 1, RunStatus.CANCELLED)
    assert snapshots.states[1]["messages"][-1]["outcome"]["status"] == "cancelled"
    assert snapshots.states[1]["activity"]["resumable"] is True

    _finish(event_projector, 1, RunStatus.RUNNING)
    assert snapshots.states[1]["messages"][-1]["outcome"] is None
    assert snapshots.states[1]["activity"]["status"] == "running"
    assert snapshots.states[1]["activity"]["resumable"] is False

    _finish(event_projector, 1, RunStatus.FAILED)
    assert snapshots.states[1]["messages"][-1]["outcome"]["status"] == "failed"
    assert snapshots.states[1]["activity"]["resumable"] is True


def test_run_events_never_write_top_level_error(
    projector: tuple[ConversationEventProjector, InMemorySnapshotService],
) -> None:
    """A6：Run 的失败只进 activity / outcome，run 事件投影不写顶层 error（它只承载命令被拒）。"""

    event_projector, snapshots = projector
    _start(event_projector)
    failure = {"code": "model_network_error", "message": "无法连接模型服务"}
    change = event_projector.process(
        RunStatusChangedEvent(
            changed_at=datetime(2026, 1, 1, 0, 0, 1, tzinfo=UTC),
            session_id=1,
            run_id=1,
            status=RunStatus.FAILED,
            error=failure,
        )
    )

    assert change is not None
    assert all(mutation.path != ("error",) for mutation in change.mutations)
    state = snapshots.states[1]
    assert "error" not in state
    assert state["activity"]["error"] == failure
    assert state["messages"][-1]["outcome"]["error"] == failure


def test_first_output_of_run_without_user_input_creates_leading_reply(
    projector: tuple[ConversationEventProjector, InMemorySnapshotService],
) -> None:
    """被结果消息唤醒新开、没有用户输入的 Run 第一次输出时建出这一回合的回复。

    回复 id 与其他回合一样按回合号编码，第一次输出同时推进 ``activity.turn``。
    """

    event_projector, snapshots = projector
    _start(event_projector)
    _finish(event_projector, 1, RunStatus.COMPLETED)
    event_projector.process(RunInitializedEvent(created_at=_RUN_CREATED_AT, session_id=1, run_id=2))

    event_projector.process(
        AssistantTextDeltaEvent(
            source_sequence=1, session_id=1, run_id=2, turn=2, part="text", delta="结"
        )
    )
    event_projector.process(
        AssistantTextDeltaEvent(
            source_sequence=1, session_id=1, run_id=2, turn=2, part="text", delta="论"
        )
    )
    event_projector.process(
        ToolCallCreatedEvent(
            session_id=1, run_id=2, turn=2, tool_call_id="call-9", tool_name="read_file"
        )
    )

    [reply] = _messages(snapshots.states[1], 2)
    assert (reply["id"], reply["role"], reply["outcome"]) == ("assistant-turn-2", "assistant", None)
    assert snapshots.states[1]["activity"]["turn"] == 2
    assert reply["parts"][0]["text"] == "结论"
    assert reply["parts"][1]["toolCallId"] == "call-9"


def test_run_and_tool_status_events_publish_the_session_status(
    projector: tuple[ConversationEventProjector, InMemorySnapshotService],
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """侧栏等处的状态推送只在 Run 开始、Run 状态迁移与工具调用状态迁移时触发（后者改变「等你操作」，
    且 Run 外的占位结算只发它）；Run 开始另推目录失效（排序时间变了）；其余事件（如流式正文、调用
    创建）不读库。"""
    from app.assistant_transport.service import conversation_event_projector as projector_module

    published: list[int] = []
    catalog: list[int] = []
    feed = type(
        "Feed",
        (),
        {
            "publish_status": staticmethod(published.append),
            "publish_session_catalog": staticmethod(catalog.append),
        },
    )()
    monkeypatch.setattr(projector_module, "get_session_feed", lambda: feed)
    event_projector, _ = projector
    _init_run(event_projector)
    _append_user_input(event_projector)
    event_projector.process(
        ToolCallCreatedEvent(
            session_id=1, run_id=1, turn=1, tool_call_id="call-hitl", tool_name="ask_user"
        )
    )
    event_projector.process(
        ToolCallStatusChangedEvent(
            session_id=1,
            run_id=1,
            tool_call_id="call-hitl",
            result=ToolMessageMetadata(status="pending"),
        )
    )
    event_projector.process(
        RunStatusChangedEvent(
            changed_at=datetime(2026, 1, 1, 0, 0, 1, tzinfo=UTC),
            session_id=1,
            run_id=1,
            status=RunStatus.COMPLETED,
        )
    )

    assert published == [1, 1, 1]
    assert catalog == [1]


def test_terminal_duration_is_derived_from_required_committed_time(projector) -> None:
    """真实时间进入结局；损坏快照的空耗时必须在边界暴露。"""
    event_projector, snapshots = projector
    _start(event_projector)
    event_projector.process(
        RunStatusChangedEvent(
            session_id=1,
            run_id=1,
            status=RunStatus.COMPLETED,
            changed_at=datetime(2026, 1, 1, 0, 0, 2, tzinfo=UTC),
        )
    )
    state = snapshots.get_state(1)
    assert state["messages"][-1]["outcome"]["durationMs"] == 2000
    state["messages"][-1]["outcome"]["durationMs"] = None
    with pytest.raises(ValueError, match="durationMs"):
        validate_snapshot(state)


def test_snapshot_rejects_removed_approval_placeholder(projector) -> None:
    """废弃字段即使值为 null，也不再进入当前协议。"""
    event_projector, snapshots = projector
    _start(event_projector)
    event_projector.process(
        ToolCallCreatedEvent(
            session_id=1,
            run_id=1,
            turn=1,
            tool_call_id="obsolete",
            tool_name="read_file",
        )
    )
    state = snapshots.get_state(1)
    part = state["messages"][-1]["parts"][-1]
    assert "approvalRequestId" not in part
    part["approvalRequestId"] = None
    with pytest.raises(ValueError, match="approvalRequestId"):
        validate_snapshot(state)


def test_run_without_a_visible_turn_keeps_its_outcome_on_activity_only(
    projector: tuple[ConversationEventProjector, InMemorySnapshotService],
) -> None:
    """Run 在任何可见输出之前就失败：结局只在 activity 上，不改写上一个 Run 的回复。"""

    event_projector, snapshots = projector
    _start(event_projector)
    _finish(event_projector, 1, RunStatus.COMPLETED)
    event_projector.process(RunInitializedEvent(created_at=_RUN_CREATED_AT, session_id=1, run_id=2))

    _finish(event_projector, 2, RunStatus.FAILED)

    state = snapshots.states[1]
    assert state["messages"][-1]["outcome"]["status"] == "completed"
    assert (state["activity"]["status"], state["activity"]["turn"]) == ("failed", None)
    assert state["activity"]["resumable"] is True
