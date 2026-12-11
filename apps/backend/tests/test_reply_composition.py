"""回复的编排清单：正文来自响应事实，实时与冷重建一致；内容按输出顺序，末尾区段固定在最后。"""

from datetime import UTC, datetime

import pytest

from app.assistant_transport.projection.event_projection import project_event
from app.assistant_transport.projection.reply_composition import compose_reply
from app.assistant_transport.projection.snapshot_rebuild import (
    rebuild_snapshot,
)
from app.assistant_transport.state.conversation_state_snapshot import (
    empty_snapshot,
    validate_snapshot,
)
from app.core.events import (
    AssistantPartClosedEvent,
    AssistantTextDeltaEvent,
    RunInitializedEvent,
    RunResultUpdatedEvent,
    RunStatusChangedEvent,
    ToolCallCreatedEvent,
    ToolCallStatusChangedEvent,
)
from app.models.message_context.message_metadata.assistant_message_metadata import (
    AssistantMessageMetadata,
)
from app.models.message_context.message_metadata.tool_message_metadata import ToolMessageMetadata
from app.models.message_context.session_context import SessionContextRecord
from app.models.run.run_record import RunRecord
from app.models.run.run_status import TERMINAL_RUN_STATUSES, RunStatus
from app.models.session.session_record import SessionRecord
from tests.placement_fixtures import PLACEMENTS

NOW = datetime(2026, 11, 7, tzinfo=UTC)


def apply(state, event):
    return project_event(event, state, PLACEMENTS)


def body_texts(snapshot) -> list[str]:
    """有结局的回复里归为正文的话。"""
    return [
        message["parts"][index]["text"]
        for message in snapshot["messages"]
        if message["outcome"] is not None
        for section in message["composition"]["sections"]
        if section["kind"] == "text" and section["zone"] == "body"
        for index in section["parts"]
    ]


@pytest.mark.parametrize(
    "status,reason,stop,content,expected",
    [
        # 完成的 Run 把最后一条响应归一后的结束原因记作 end_reason：只有正常说完才算最终回复。
        ("completed", "end", "end", "最终结论", True),
        ("completed", "truncated", "truncated", "被截断", False),
        ("completed", "end", "end", "  ", False),
        # 没有完成的 Run，end_reason 是 Run 自己的结局，最后一条响应的结束原因不参与判断。
        ("cancelled", "user_cancelled", None, "部分内容", False),
        ("cancelled", "runtime_restarted", "end", "中断内容", False),
        ("failed", "max_steps", "end", "诊断信息", False),
        ("failed", "model_content_blocked", "refusal", "不能回答", False),
    ],
)
def test_live_and_rebuild_agree(status, reason, stop, content, expected):
    state = empty_snapshot()
    apply(state, RunInitializedEvent(session_id=7, run_id=1, created_at=NOW))
    for sequence, text in [(1, "中途进展"), (2, content)]:
        apply(
            state,
            AssistantTextDeltaEvent(
                session_id=7, run_id=1, turn=1, source_sequence=sequence, delta=text
            ),
        )
        apply(
            state,
            AssistantPartClosedEvent(session_id=7, run_id=1, turn=1, source_sequence=sequence),
        )
    apply(
        state,
        RunStatusChangedEvent(
            changed_at=datetime(2026, 1, 1, 0, 0, 1, tzinfo=UTC),
            session_id=7,
            run_id=1,
            status=RunStatus(status),
            end_reason=reason,
            response_sequences=[2],
        ),
    )
    validate_snapshot(state)
    rows = [
        SessionContextRecord(
            session_id=7,
            run_id=1,
            sequence=sequence,
            include_in_context=True,
            message={"role": "assistant", "content": text},
            # 厂商原值只供排查：冷重建看归一后的 stop，不看 finish_reason。
            metadata=AssistantMessageMetadata(stop=stop, finish_reason="stop"),
            turn=1,
        )
        for sequence, text in [(1, "中途进展"), (2, content)]
    ]
    session = SessionRecord(
        id=7, workspace_id=1, title="验收", current_run_id=1, created_at=NOW, updated_at=NOW
    )
    run = RunRecord(
        id=1,
        session_id=7,
        status=status,
        end_reason=reason,
        final_output="结构化支线的其他内容",
        created_at=NOW,
        updated_at=NOW,
        ended_at=NOW if status in TERMINAL_RUN_STATUSES else None,
    )
    cold = rebuild_snapshot(session, [run], rows, PLACEMENTS)
    validate_snapshot(cold)
    for snapshot in (state, cold):
        assert body_texts(snapshot) == ([content] if expected else [])


def test_all_text_parts_from_final_response_marked_and_structured_result_does_not_erase():
    state = empty_snapshot()
    apply(state, RunInitializedEvent(session_id=7, run_id=1, created_at=NOW))
    for sequence, text in [(1, "草稿"), (2, "结论上半"), (2, "结论下半")]:
        apply(
            state,
            AssistantTextDeltaEvent(
                session_id=7, run_id=1, turn=1, source_sequence=sequence, delta=text
            ),
        )
        apply(
            state,
            AssistantPartClosedEvent(session_id=7, run_id=1, turn=1, source_sequence=sequence),
        )
    apply(
        state,
        RunStatusChangedEvent(
            changed_at=datetime(2026, 1, 1, 0, 0, 1, tzinfo=UTC),
            session_id=7,
            run_id=1,
            status=RunStatus.COMPLETED,
            end_reason="end",
            response_sequences=[2],
        ),
    )
    apply(
        state, RunResultUpdatedEvent(session_id=7, run_id=1, end_reason="structured_output_failed")
    )
    assert body_texts(state) == ["结论上半", "结论下半"]
    validate_snapshot(state)


def _complete_turn(state, run_id: int, turn: int, text: str, end_reason: str = "end") -> None:
    apply(state, RunInitializedEvent(session_id=7, run_id=run_id, created_at=NOW))
    apply(
        state,
        AssistantTextDeltaEvent(
            session_id=7, run_id=run_id, turn=turn, source_sequence=turn, delta=text
        ),
    )
    apply(
        state,
        AssistantPartClosedEvent(session_id=7, run_id=run_id, turn=turn, source_sequence=turn),
    )
    apply(
        state,
        RunStatusChangedEvent(
            changed_at=datetime(2026, 1, 1, 0, 0, turn, tzinfo=UTC),
            session_id=7,
            run_id=run_id,
            status=RunStatus.COMPLETED,
            end_reason=end_reason,
            response_sequences=[turn],
        ),
    )


def test_later_runs_neither_clear_earlier_final_replies_nor_receive_their_results():
    """后一个 Run 的最终回复与结构化结果只落在它自己的回复上，不清除、不改写前一个 Run 的。"""
    state = empty_snapshot()
    _complete_turn(state, 1, 1, "第一个结论")
    _complete_turn(state, 2, 2, "第二个结论")
    apply(
        state, RunResultUpdatedEvent(session_id=7, run_id=2, end_reason="structured_output_failed")
    )
    validate_snapshot(state)
    first, second = state["messages"]
    assert (first["id"], second["id"]) == ("assistant-turn-1", "assistant-turn-2")
    assert body_texts(state) == ["第一个结论", "第二个结论"]
    assert first["outcome"]["endReason"] == "end"
    assert second["outcome"]["endReason"] == "structured_output_failed"


# ---- 编排规则（纯函数） ----


def _text(text: str, sequence: int = 1) -> dict:
    return {"type": "text", "text": text, "status": "completed", "sourceSequence": sequence}


def _call(call_id: str, *, status: str = "completed", **fields) -> dict:
    return {
        "type": "tool-call",
        "toolCallId": call_id,
        "toolName": fields.pop("tool", "read_file"),
        "status": status,
        "awaitingUser": False,
        **fields,
    }


def _widget(call_id: str, title: str) -> dict:
    return _call(
        call_id,
        tool="show_widget",
        widget={"title": title, "code": f"<p>{call_id}</p>", "height": 80, "screenshot": None},
    )


def _file(key: str) -> dict:
    return {"type": "file", "key": key, "caption": None}


def _letter(part_id: str) -> dict:
    return {
        "type": "agent-message",
        "id": part_id,
        "text": "汇报",
        "source": {"sessionId": 3, "name": "子 Agent", "report": None},
    }


def _message(parts: list[dict], body: list[int] | None) -> dict:
    """``body`` 给出时表示 Run 已落定、正文是这些序号（空表示没有最终正文）；``None`` 表示还没有结局。"""
    outcome = {"status": "completed", "endReason": "end", "error": None, "durationMs": 1}
    answer = [at for at, part in enumerate(parts) if part.get("sourceSequence") in (body or [])]
    return {
        "parts": parts,
        "outcome": None if body is None else outcome,
        "composition": {"final": bool(answer), "answer": answer, "sections": []},
    }


def _compose(parts: list[dict], *, body: list[int] | None = None, settled: bool = True) -> list[tuple]:
    composed = compose_reply(_message(parts, body), settled=settled, placements=PLACEMENTS)
    return [(section["kind"], section["zone"], section["parts"]) for section in composed["sections"]]


def test_cards_and_their_explanations_stay_in_the_order_they_were_written() -> None:
    parts = [
        _text("我先查代码", 1),
        _call("c1"),
        _text("原理如下", 2),
        _widget("w1", "flow"),
        _text("图里可以看到", 3),
        _call("c2"),
        _text("总结", 4),
        _call("n1", tool="offer_next_step", displayData={"kind": "next-step"}),
    ]
    assert _compose(parts, body=[2, 3, 4]) == [
        ("text", "process", [0]),
        ("calls", "process", [1]),
        ("text", "body", [2]),
        ("widget", "body", [3]),
        ("text", "body", [4]),
        ("calls", "process", [5]),
        ("text", "body", [6]),
        ("next-step", "footer", [7]),
    ]


def test_everything_is_shown_while_the_outcome_is_unknown() -> None:
    parts = [_text("旁白"), _call("c1"), _text("还在写")]
    # 运行中、以及分叉继承来的历史（没有本地结局）分不清哪段是最终正文，一律照常显示。
    expected = [("text", "body", [0]), ("calls", "process", [1]), ("text", "body", [2])]
    assert _compose(parts, settled=False) == expected
    assert _compose(parts, settled=True) == expected


def test_a_stopped_reply_has_no_final_body() -> None:
    assert _compose([_text("半截")], body=[]) == [("text", "process", [0])]


def test_a_revised_card_keeps_its_first_position_and_shows_the_latest_version() -> None:
    parts = [
        _widget("w1", "flow"),
        _text("标题被裁了", 2),
        _widget("w2", "flow"),
        _text("解释", 3),
        _widget("w3", "other"),
    ]
    assert _compose(parts, body=[3]) == [
        ("widget", "body", [2]),
        ("text", "process", [1]),
        # 修改那次调用留在过程里，另一张卡片各占各的位置。
        ("calls", "process", [2]),
        ("text", "body", [3]),
        ("widget", "body", [4]),
    ]


def test_a_card_that_never_rendered_leaves_only_its_failed_call() -> None:
    parts = [_text("原理如下", 1), _call("w1", tool="show_widget", status="failed"), _text("文字说明", 2)]
    assert _compose(parts, body=[1, 2]) == [
        ("text", "body", [0]),
        ("calls", "process", [1]),
        ("text", "body", [2]),
    ]


def test_deliverables_stay_where_they_were_presented_and_keep_the_last_copy() -> None:
    parts = [
        _text("结论", 1),
        _call("d1", tool="present_deliverables", deliverables=[_file("a"), _file("b")]),
        _call("d2", tool="present_deliverables", deliverables=[_file("b")]),
        _call("d3", tool="present_deliverables", deliverables=[_file("b")]),
    ]
    sections = compose_reply(_message(parts, None), settled=True, placements=PLACEMENTS)["sections"]
    # 排在答案后面交付的就显示在答案后面，不再往上挪；成果全被重交的那张不再是卡片。
    assert [(s["kind"], s["parts"], s.get("keys")) for s in sections] == [
        ("text", [0], None),
        ("deliverables", [1], ["a"]),
        # 被后来一次取代的交付在过程里留一行，与改过的卡片相同。
        ("calls", [2], None),
        ("deliverables", [3], ["b"]),
    ]


def test_footer_order_is_fixed_no_matter_when_the_calls_happened() -> None:
    parts = [
        _call("n1", tool="offer_next_step", displayData={"kind": "next-step"}),
        _call("n2", tool="offer_next_step", displayData={"kind": "next-step"}),
        _call("m1", status="failed", mcpSignIn={"scope": "system", "server": "gh"}),
        _call("m2", status="failed", mcpSignIn={"scope": "system", "server": "gh"}),
        _call("p1", tool="start_session", displayData={"kind": "session-proposal"}),
        _call("g1", tool="propose_configuration", displayData={"kind": "configuration-proposal"}),
        _call("f1", displayData={"kind": "file-changes", "changes": [{"workspacePath": "a.py"}]}),
        _text("总结", 9),
    ]
    sections = _compose(parts, body=[9])
    assert [(kind, at) for kind, zone, at in sections if zone == "footer"] == [
        ("changes", [6]),
        ("configuration", [5]),
        ("proposals", [4]),
        ("sign-ins", [2]),
        ("next-step", [1]),
    ]
    # 运行中：要用户处理的做好就给，总结性的等落定；提议不另在过程里占一行。
    running = _compose(parts, settled=False)
    assert [kind for kind, zone, _ in running if zone == "footer"] == ["configuration", "proposals", "sign-ins"]
    assert [at for kind, zone, at in running if zone == "process"] == [[2, 3, 6]]


# 目的：没做成的不冒充卡片；潜在缺陷：只看工具声明，失败的提议也在末尾画一张空卡，过程里却看不到失败。
@pytest.mark.parametrize("tool", ["start_session", "propose_configuration", "offer_next_step", "present_deliverables"])
def test_a_card_tool_that_failed_is_a_process_row(tool: str) -> None:
    assert _compose([_call("x", tool=tool, status="failed")]) == [("calls", "process", [0])]


# 目的：复制回复取哪些话由后端给；潜在缺陷：停下的回复没有最终正文，复制出来是空的。
def test_answer_lists_the_text_to_copy() -> None:
    parts = [_text("旁白", 1), _call("c1"), _text(" ", 2), _text("结论", 3)]

    def answer(body: list[int] | None) -> tuple[bool, list[int]]:
        composed = compose_reply(_message(parts, body), settled=body is not None, placements=PLACEMENTS)
        return composed["final"], composed["answer"]

    assert answer(None) == (False, [0, 3])
    assert answer([]) == (False, [0, 3])
    assert answer([3]) == (True, [3])


def test_changes_outside_the_workspace_make_no_changes_card() -> None:
    outside = {"kind": "file-changes", "changes": [{"workspacePath": None}]}
    assert _compose([_call("f1", displayData=outside)]) == [("calls", "process", [0])]


def test_hidden_calls_appear_only_when_the_user_needs_to_see_them() -> None:
    parts = [
        _call("q1", tool="wait_messages"),
        _call("q2", tool="wait_messages", status="failed"),
        _call("q3", tool="wait_messages", status="cancelled"),
        _call("q4", tool="wait_messages", status="pending", background={"label": "x"}),
    ]
    assert _compose(parts) == [("calls", "process", [1, 2, 3])]


def test_blank_text_neither_shows_nor_splits_and_letters_group_together() -> None:
    parts = [
        _call("c1"),
        _text("\n"),
        _call("c2"),
        _letter("m1"),
        _text(" "),
        _letter("m2"),
        _call("c3"),
        _letter("m3"),
    ]
    assert _compose(parts) == [
        ("calls", "process", [0, 2]),
        ("agents", "body", [3, 5]),
        ("calls", "process", [6]),
        ("agents", "body", [7]),
    ]


# ---- 何时重算 ----


def _running_state():
    state = empty_snapshot()
    apply(state, RunInitializedEvent(session_id=7, run_id=1, created_at=NOW))
    return state


def _delta(text: str, turn: int = 1, sequence: int = 1) -> AssistantTextDeltaEvent:
    return AssistantTextDeltaEvent(
        session_id=7, run_id=1, turn=turn, source_sequence=sequence, delta=text
    )


def _recomposed(applied) -> bool:
    return any(mutation.path[-1] == "sections" for mutation in applied)


def test_streaming_text_does_not_resend_the_composition() -> None:
    state = _running_state()
    # 空白先到：还没有可显示的段；有字之后才进清单，再往后只是变长。
    assert not _recomposed(apply(state, _delta("\n")))
    assert _recomposed(apply(state, _delta("结论")))
    assert not _recomposed(apply(state, _delta("继续写")))
    validate_snapshot(state)


def test_a_new_turn_settles_the_reply_it_leaves() -> None:
    """插话开出新回合后，前一条回复不再推进：它的改动卡这时就该出现，不等整个 Run 结束。"""
    state = _running_state()
    created = ToolCallCreatedEvent(
        session_id=7, run_id=1, tool_call_id="c1", tool_name="write_file", turn=1
    )
    apply(state, created)
    changes = {"kind": "file-changes", "changes": [{"workspacePath": "a.py"}]}
    apply(
        state,
        ToolCallStatusChangedEvent(
            session_id=7,
            run_id=1,
            tool_call_id="c1",
            result=ToolMessageMetadata(status="completed", display_data=changes),
        ),
    )

    def kinds(index: int) -> list[str]:
        return [section["kind"] for section in state["messages"][index]["composition"]["sections"]]

    assert kinds(0) == ["calls"]
    apply(state, _delta("新回合", turn=2, sequence=2))
    assert kinds(0) == ["calls", "changes"]
    validate_snapshot(state)
