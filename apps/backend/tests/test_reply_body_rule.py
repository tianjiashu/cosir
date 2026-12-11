"""哪些话算正文：介绍卡片与交付物的话、和按钮写在一起的答案都算，修卡片与查资料时说的话不算。

潜在缺陷：只认最后一条回复时，答案被当成过程折叠，分叉 Agent 汇报给父 Agent 的 ``final_output`` 也只剩收尾。
"""

from datetime import UTC, datetime

import pytest

from app.assistant_transport.projection.event_projection import project_event
from app.assistant_transport.projection.snapshot_rebuild import rebuild_snapshot
from app.assistant_transport.state.conversation_state_snapshot import (
    empty_snapshot,
    validate_snapshot,
)
from app.core.context.reply_body import CommittedResponse, ReplyCall, reply_body_sequences
from app.core.events import (
    AssistantPartClosedEvent,
    AssistantTextDeltaEvent,
    RunInitializedEvent,
    RunStatusChangedEvent,
)
from app.models.message_context.message_metadata.assistant_message_metadata import (
    AssistantMessageMetadata,
)
from app.models.message_context.session_context import SessionContextRecord
from app.models.run.run_record import RunRecord
from app.models.run.run_status import RunStatus
from app.models.session.session_record import SessionRecord
from app.core.tool.tool_placement import ToolPlacements
from tests.placement_fixtures import PLACEMENTS

NOW = datetime(2026, 11, 18, tzinfo=UTC)


SILENT = "(silent)"


def _call(tool: str) -> ReplyCall:
    name, _, title = tool.rstrip("!").partition(":")
    placement = PLACEMENTS.of(name)
    identity = (title or "图") if placement.identity else None
    return ReplyCall(placement.area, identity, completed=not tool.endswith("!"))


def body(*responses: tuple[str, ...], turns: tuple[int, ...] | None = None) -> list[int]:
    """每个参数是一条回复调用的工具：``名字:标题`` 给出标题（卡片默认都是同一张），末尾加 ``!`` 表示没成功，
    开头放一个 ``SILENT`` 表示这条没说话。返回正文所在的位置（从 1 起）。"""
    turns = turns or (1,) * len(responses)
    return reply_body_sequences(
        [
            CommittedResponse(
                index, turn, SILENT not in tools, tuple(_call(tool) for tool in tools if tool != SILENT)
            )
            for index, (tools, turn) in enumerate(zip(responses, turns, strict=True), start=1)
        ]
    )


@pytest.mark.parametrize(
    ("responses", "expected"),
    [
        # 查资料时的话是过程，最后一条是正文。
        ([("read_file",), ()], [2]),
        # 答案与按钮写在一起，之后补一句收尾。
        ([("browser_navigate",), ("offer_next_step",), ()], [2, 3]),
        # 两种提议同样：话在说为什么提议，卡片在末尾，不能把它折起来。
        ([("read_file",), ("start_session",), ()], [2, 3]),
        ([("read_file",), ("propose_configuration",), ("offer_next_step",), ()], [2, 3, 4]),
        # 按钮混着普通调用：那句话说的是手头的活。
        ([("offer_next_step", "read_file"), ()], [2]),
        # 引出卡片的、紧接着解释它的都是正文，中间隔着查资料也不丢。
        ([("read_file",), ("show_widget",), ("read_file",), ("read_file",), ()], [2, 3, 5]),
        # 同一条里既放卡片又干别的：话是说给卡片的。
        ([("show_widget", "read_file"), ("read_file",), ()], [1, 2, 3]),
        # 修卡片时说的话是过程，修好之后的解释是正文。
        ([("show_widget",), ("edit_widget",), ("edit_widget",), ("read_file",), ()], [1, 4, 5]),
        # 用同一个标题重画也是修改（真实模型常这么修），换个标题才是另一张。
        ([("show_widget:流程",), ("show_widget:流程",), ("edit_widget:流程",), ()], [1, 4]),
        ([("show_widget:流程",), ("show_widget:对比",), ()], [1, 2, 3]),
        # 重画的同时放了新的一张：话里有要看的内容。
        ([("show_widget:流程",), ("show_widget:流程", "show_widget:对比"), ()], [1, 2, 3]),
        # 这个回合里还没放过内容，改上一条回复里的卡片就是这次要给用户看的。
        ([("edit_widget",), ()], [1, 2]),
        # 先放一张新的，再改上一条回复里的另一张：后者也是第一次出现。
        ([("show_widget:甲",), ("edit_widget:乙",), ()], [1, 2, 3]),
        # 先改再整张重画，还是同一张。
        ([("edit_widget",), ("show_widget",), ()], [1, 3]),
        # 没画出来就不算放了内容：之后查资料、修它的话是过程，引出它的话仍在。
        ([("show_widget!",), ("read_file",), ("edit_widget",), ()], [1, 4]),
        # 到最后也没画出来：引出它的话下面什么都没有，改用文字的那条就是正文。
        ([("show_widget!",), ("show_widget!",), ()], [3]),
        ([("show_widget:甲",), ("show_widget:乙!",), ()], [1, 3]),
        ([("present_deliverables",), ("offer_next_step",), ()], [1, 2, 3]),
        # 交付失败或被拒：写在一起的就是答案，不能因为路径写错就折起来；补交成功与否都一样。
        ([("present_deliverables!",), ("present_deliverables",), ()], [1, 2, 3]),
        ([("read_file",), ("present_deliverables!",), ()], [2, 3]),
        # 按钮和别的回复类调用写在一起仍是答案，旁边那张画没画成都不影响。
        ([("offer_next_step", "present_deliverables!"), ()], [1, 2]),
        ([("offer_next_step", "show_widget!"), ()], [1, 2]),
        ([("start_session", "wait_messages"), ()], [1, 2]),
        # 第一次没说话就画失败了，第二次才介绍它：这句是引出，不是修改。
        ([(SILENT, "show_widget!"), ("show_widget",), ()], [1, 2, 3]),
        # 没说话但画出来了：之后的话在说修改。
        ([(SILENT, "show_widget"), ("show_widget",), ()], [1, 3]),
        # 停下前被提醒再走一步：没带调用的那条会被重写，不算。
        ([(), ("wait_messages",), ()], [3]),
        # Run 没在回复上结束。
        ([(), ("offer_next_step",)], []),
        ([], []),
    ],
)
def test_which_responses_are_the_body(responses, expected) -> None:
    assert body(*responses) == expected


def test_only_the_last_turn_is_considered() -> None:
    # 更早回合的回复没有 Run 结局，全部话都照常展示，不在这里选。
    assert body(("show_widget",), ("edit_widget",), (), turns=(1, 2, 2)) == [2, 3]


def _rows() -> list[SessionContextRecord]:
    def row(sequence: int, text: str, tool: str | None, stop: str) -> SessionContextRecord:
        message: dict = {"role": "assistant", "content": text}
        if tool:
            message["tool_calls"] = [
                {
                    "id": f"call-{sequence}",
                    "type": "function",
                    "function": {"name": tool, "arguments": "{}"},
                }
            ]
        return SessionContextRecord(
            session_id=7,
            run_id=1,
            sequence=sequence,
            include_in_context=True,
            message=message,
            metadata=AssistantMessageMetadata(stop=stop),
            turn=1,
        )

    return [
        row(1, "", "browser_navigate", "tool_use"),
        row(3, "四篇高赞帖的完整答案", "offer_next_step", "tool_use"),
        row(5, "想细读告诉我", None, "end"),
    ]


def _body_texts(snapshot) -> list[str]:
    return [
        message["parts"][index]["text"]
        for message in snapshot["messages"]
        if message["composition"] is not None
        for section in message["composition"]["sections"]
        if section["kind"] == "text" and section["zone"] == "body"
        for index in section["parts"]
    ]


def test_live_projection_and_cold_rebuild_mark_the_same_answer() -> None:
    session = SessionRecord(
        id=7, workspace_id=1, title="验收", current_run_id=1, created_at=NOW, updated_at=NOW
    )
    run = RunRecord(
        id=1, session_id=7, status="completed", end_reason="end", created_at=NOW, updated_at=NOW, ended_at=NOW
    )
    cold = rebuild_snapshot(session, [run], _rows(), PLACEMENTS)
    validate_snapshot(cold)
    assert _body_texts(cold) == ["四篇高赞帖的完整答案", "想细读告诉我"]

    state = empty_snapshot()
    project_event(RunInitializedEvent(session_id=7, run_id=1, created_at=NOW), state, ToolPlacements({}))
    for sequence, text in [(3, "四篇高赞帖的完整答案"), (5, "想细读告诉我")]:
        for event in [
            AssistantTextDeltaEvent(
                session_id=7, run_id=1, turn=1, source_sequence=sequence, delta=text
            ),
            AssistantPartClosedEvent(session_id=7, run_id=1, turn=1, source_sequence=sequence),
        ]:
            project_event(event, state, ToolPlacements({}))
    done = RunStatusChangedEvent(
        changed_at=NOW,
        session_id=7,
        run_id=1,
        status=RunStatus.COMPLETED,
        end_reason="end",
        response_sequences=[3, 5],
    )
    project_event(done, state, ToolPlacements({}))
    assert _body_texts(state) == _body_texts(cold)

    # 不认识回复本身那类工具时（旧规则）只剩收尾——这正是被修掉的现象。
    assert _body_texts(rebuild_snapshot(session, [run], _rows(), ToolPlacements({}))) == ["想细读告诉我"]


# 目的：分叉 Agent 汇报给父 Agent 的 ``final_output`` 带上完整答案；潜在缺陷：只剩调用之后那句收尾。
def test_final_output_joins_every_body_segment() -> None:
    from app.core.context.context_entry import ContextEntry
    from app.core.context.runtime_message_context_manager import RuntimeMessageContextManager

    def entry(
        sequence: int, content: str, tool: str | None = None, run_id: int = 9
    ) -> ContextEntry:
        message: dict = {"role": "assistant", "content": content}
        if tool:
            message["tool_calls"] = [
                {
                    "id": f"c{sequence}",
                    "type": "function",
                    "function": {"name": tool, "arguments": "{}"},
                }
            ]
        return ContextEntry(message, run_id, sequence, turn=1)

    manager = object.__new__(RuntimeMessageContextManager)
    manager.current_run_id = 9
    manager._entries = [
        entry(1, "上一个 Run 的话", run_id=8),
        entry(3, "", "read_file"),
        entry(5, "完整答案", "offer_next_step"),
        entry(7, "收尾"),
    ]
    assert manager.reply_body(PLACEMENTS) == ([5, 7], "完整答案\n\n收尾")
