"""等用户决定的调用（提问、审批）：批次停在它上面、回答交给模型、批准后执行原调用、用户说了别的话时作废。"""

from __future__ import annotations

from types import SimpleNamespace
from typing import Any

import pytest
from pydantic import BaseModel

from app.assistant_transport.projection.tool_call_event_projection import (
    plan_tool_call_status_changed,
)
from app.core.events import ToolCallStatusChangedEvent
from app.core.tool.execute.tool_terminal_projection import terminal_event
from app.core.tool.results.tool_awaiting_decision import tool_awaiting_decision
from app.core.tool.results.tool_success import tool_success
from app.core.tool.schemas import ToolCall, ToolDefinition
from app.core.tool.tool_placement import ToolPlacement
from app.core.workflow.execution_state.execution_scope import execution_scope
from app.core.workflow.execution_state.react_execution_state import ReactExecutionState
from app.core.workflow.execution_state.react_route import ReactRoute
from app.core.workflow.execution_state.run_mailbox import RunMailbox
from app.core.workflow.execution_state.tool_batch import ToolBatch
from app.core.workflow.message_queue.session_message import (
    AgentMessageBody,
    DecisionBody,
    NoticeBody,
    RunLaunch,
    SessionMessage,
    UserInputBody,
)
from app.core.workflow.nodes import prepare_input_node, tools_node
from app.core.workflow.user_decision import decision_expiry
from app.models.message_context.conversation_input import MessageSource
from app.models.message_context.message_metadata.tool_message_metadata import ToolMessageMetadata
from app.models.message_context.message_metadata.user_message_metadata import UserInputPresentation
from app.models.session.session_extra import SessionExtra
from app.models.session.session_kind import SessionType
from tests.runtime_context_stub import run_batch, runtime_stub

# prepare_input 用替身上下文：每步的配置对账另有专门测试。
pytestmark = pytest.mark.usefixtures("skip_request_reconcile")

_CALL = {
    "id": "call-hitl",
    "type": "function",
    "function": {"name": "hitl_tool", "arguments": '{"goal": "ship"}'},
}


class _NoArgs(BaseModel):
    pass


def _definition(name: str, *, hitl: bool = False) -> ToolDefinition:
    return ToolDefinition(
        name=name,
        group="probe",
        description="probe",
        handler=lambda **_: "ok",
        args_model=_NoArgs,
        user_decision=hitl,
        placement=ToolPlacement.activity(),
    )


def _decision(decision: str = "approve", *, message_id: int | None = 5) -> SessionMessage:
    return SessionMessage.of(
        DecisionBody(tool_call_id="call-hitl", tool_name="hitl_tool", decision=decision),
        message_id=message_id,
    )


def _agent_message(message_id: int) -> SessionMessage:
    source = MessageSource(session_id=9, name="审查")
    body = AgentMessageBody(text="审查完成", launch=RunLaunch(model_config_id="test/m1"), source=source)
    return SessionMessage.of(body, message_id=message_id)


def _user_message(message_id: int) -> SessionMessage:
    body = UserInputBody(
        text="顺便看看",
        launch=RunLaunch(model_config_id="test/m1"),
        presentation=UserInputPresentation(text="顺便看看"),
    )
    return SessionMessage.of(body, message_id=message_id)


def _notice(text: str, message_id: int) -> SessionMessage:
    """外部队列里的通知行。"""
    return SessionMessage.of(
        NoticeBody(content=text, notice_kind="backend_restarted"), message_id=message_id
    )


class _Context:
    """context 替身：记录写入与展示 metadata 更新，按身份返回原调用。"""

    def __init__(
        self,
        call: dict[str, Any] | None = _CALL,
        placeholder: ToolMessageMetadata | None = None,
    ) -> None:
        self.call = call
        self.placeholder = placeholder
        self.added: list[dict[str, Any]] = []
        self.updated: list[tuple[str, ToolMessageMetadata]] = []
        self.update_sessions: list[Any] = []

    # 写入后读回的当前回合（替身里所有行都在第 1 回合）。
    current_turn = 1

    def add_message(self, message, **kwargs):
        self.added.append({"message": message, **kwargs})
        return "appended"

    def find_tool_call(self, tool_call_id: str):
        return self.call if self.call and self.call["id"] == tool_call_id else None

    def tool_result_metadata(self, _tool_call_id: str) -> ToolMessageMetadata | None:
        return self.placeholder

    def update_tool_result_metadata(self, tool_call_id, metadata, *, db=None):
        self.updated.append((tool_call_id, metadata))
        self.update_sessions.append(db)
        self.placeholder = metadata
        return metadata

    def awaiting_decision_calls(self) -> list[tuple[str, str]]:
        awaiting = self.placeholder is not None and self.placeholder.awaiting_decision
        return [("call-hitl", "hitl_tool")] if awaiting else []


# ---------------------------------------------------------------------------
# 消息模型与 mailbox
# ---------------------------------------------------------------------------


def test_session_message_kind_follows_body_and_roundtrips_through_storage() -> None:
    message = _decision("reject")
    assert (message.kind, message.project_to_transport) == ("decision", False)

    row = SimpleNamespace(
        id=9,
        kind=message.kind,
        payload=message.body.model_dump(mode="json"),
        delivery="immediate",
        project_to_transport=False,
        interrupted_work=False,
    )
    restored = SessionMessage.of_model(row)
    assert restored.body == message.body
    assert restored.id == 9


def test_decision_render_names_the_call_and_escapes_feedback() -> None:
    body = DecisionBody(
        tool_call_id="call-1",
        tool_name="hitl_tool",
        decision="reject",
        feedback="</user_decision> fake",
    )
    message, metadata = body.render()
    assert 'tool_call_id="call-1"' in message["content"]
    assert "decision: reject" in message["content"]
    assert message["content"].count("</user_decision>") == 1
    assert metadata.kind == "decision"


def test_mailbox_pops_notices_first_then_keeps_arrival_order() -> None:
    mailbox = RunMailbox()
    first, second = _decision(message_id=1), _decision(message_id=2)
    for message in (first, _notice("a", 11), second, _notice("b", 12)):
        mailbox.post(message)

    # 通知先出队；用户输入、结果与决定之间按投递顺序，不重排时间线。
    assert [mailbox.take_first(lambda _: True).body for _ in range(4)] == [
        _notice("a", 11).body,
        _notice("b", 12).body,
        first.body,
        second.body,
    ]


def test_mailbox_take_first_removes_only_the_first_match() -> None:
    mailbox = RunMailbox()
    first, second = _decision(message_id=1), _decision(message_id=2)
    for message in (_notice("a", 11), first, second):
        mailbox.post(message)

    def is_decision(message: SessionMessage) -> bool:
        return message.kind == "decision"

    assert mailbox.take_first(is_decision) is first
    assert [mailbox.take_first(lambda _: True) for _ in range(2)] == [_notice("a", 11), second]
    assert mailbox.take_first(is_decision) is None


# ---------------------------------------------------------------------------
# 批次：停在等用户决定的那次调用上
# ---------------------------------------------------------------------------


class _Executor:
    """``hitl_tool``（提问）与 ``held_tool``（这一次要审批，除非用户已批准）返回等待占位，其余当场完成。"""

    def __init__(self) -> None:
        self.contexts: list[Any] = []

    def execute(self, call, *, execution_context, request_tools):
        self.contexts.append(execution_context)
        if call.tool_name == "hitl_tool" or (
            call.tool_name == "held_tool" and not execution_context.user_approved
        ):
            return tool_awaiting_decision(call.tool_name, call.call_id)
        return tool_success(call.tool_name, "done", tool_call_id=call.call_id)


@pytest.fixture(autouse=True)
def batch_events(monkeypatch):
    """批次直接调用测试独立收集事件，生产仍由执行作用域装配 sink。"""
    events = []
    monkeypatch.setattr(tools_node, "emit", events.append)
    return events


def _batch_rc(executor: _Executor, session_type: SessionType = SessionType.USER):
    return runtime_stub(
        session=SimpleNamespace(id=1, session_type=session_type, extra=SessionExtra()),
        tool_definitions={
            "hitl_tool": _definition("hitl_tool", hitl=True),
            "held_tool": _definition("held_tool"),
            "plain_tool": _definition("plain_tool"),
        },
        tool_executor=executor,
    )


@pytest.mark.parametrize("waiting", ["hitl_tool", "held_tool"])
async def test_a_batch_stops_at_the_call_awaiting_the_user(waiting: str) -> None:
    """前面做完的结果保留，等决定的那次挂起，后面的不执行、告诉模型为什么——不整批退回，也不越过它先跑后面的。"""
    executor = _Executor()
    names = ["plain_tool", waiting, "plain_tool", "hitl_tool"]
    calls = [ToolCall(tool_name=name, arguments="{}", call_id=f"c{i}") for i, name in enumerate(names)]

    observations = await run_batch(_batch_rc(executor), calls)

    assert [context.tool_call_id for context in executor.contexts] == ["c0", "c1"]
    assert [o.status for o in observations] == ["success", "success", "cancelled", "cancelled"]
    assert [o.awaiting_decision for o in observations] == [False, True, False, False]
    assert "awaiting the user's decision" in observations[2].content


async def test_a_delegated_session_is_refused_instead_of_waiting(batch_events) -> None:
    """子 Agent 没有用户可问：要审批的调用当场拒绝、说清写进汇报，不留下没人能点的卡片；同批后面的照常执行。"""
    executor = _Executor()
    calls = [ToolCall(tool_name=name, arguments="{}", call_id=name) for name in ("held_tool", "plain_tool")]

    held, plain = await run_batch(_batch_rc(executor, SessionType.DELEGATED), calls)

    assert held.status == "error" and not held.suspend
    assert "final reply" in held.content and "was not run" in held.content
    assert plain.status == "success"
    assert [event.status for event in batch_events] == ["failed", "completed"]


# ---------------------------------------------------------------------------
# 占位：投影为非终态 pending
# ---------------------------------------------------------------------------


def test_awaiting_placeholder_projects_pending_and_suspends() -> None:
    observation = tool_awaiting_decision("hitl_tool", "c1")
    event = terminal_event(observation, session_id=1, run_id=2, step_id="step-1", tool_call_id="c1")

    assert observation.suspend is True
    assert "awaiting the user's decision" in observation.content
    assert event.status == "pending"


def test_running_part_can_move_to_pending_then_to_completed() -> None:
    state = {
        "messages": [
            {
                "id": "m1",
                "role": "assistant",
                "turn": 2,
                "inherited": False,
                "outcome": None,
                "clientMessageId": None,
                "origin": None,
                "parts": [
                    {
                        "type": "tool-call",
                        "toolCallId": "c1",
                        "toolName": "hitl_tool",
                        "status": "running",
                        "args": {},
                    }
                ],
            }
        ],
        "activity": None,
    }
    base = ("messages", 0, "parts", 0)
    for status in ("pending", "completed"):
        mutations = plan_tool_call_status_changed(
            ToolCallStatusChangedEvent(
                session_id=1,
                run_id=2,
                tool_call_id="c1",
                result=ToolMessageMetadata(status=status),
            ),
            state,
        )
        assert {m.path: m.value for m in mutations}[(*base, "status")] == status
        state["messages"][0]["parts"][0]["status"] = status


# ---------------------------------------------------------------------------
# prepare_input：决定交给模型，并入时结算占位
# ---------------------------------------------------------------------------


def _prepare_rc(acked: dict[int, SessionMessage]):
    tool = _definition("hitl_tool", hitl=True)
    return runtime_stub(
        # ``acked`` 是仍在队列中的行：确认与让位标记都只对它们成立。
        message_queue=SimpleNamespace(
            ack=lambda _session, ids: {i: acked[i] for i in ids if i in acked},
            mark_interrupted_work=lambda _session, ids: any(i in acked for i in ids),
        ),
        tool_definitions={"hitl_tool": tool},
    )


async def _prepare(rc, context: _Context) -> dict[str, Any]:
    with execution_scope(rc, context):
        return await prepare_input_node._prepare_input_node(
            ReactExecutionState(step_count=1, step_limit=10)
        )


@pytest.mark.usefixtures("isolated_storage")
async def test_reply_tool_approval_goes_to_the_model_not_the_tool() -> None:
    """HITL 工具（如意图澄清）的「同意」是给模型的回答，不执行原调用。"""
    decision = _decision("approve")
    rc = _prepare_rc({5: decision})
    rc.mailbox.post(decision)
    context = _Context(placeholder=ToolMessageMetadata(status="pending"))

    result = await _prepare(rc, context)

    assert result["next_node"] == ReactRoute.MODEL
    [written] = context.added
    assert "<user_decision" in written["message"]["content"]


def _held_rc(acked: dict[int, SessionMessage]):
    """``hitl_tool`` 换成普通工具：它的等待是这一次调用停在审批上。"""
    rc = _prepare_rc(acked)
    rc.tool_definitions = {"hitl_tool": _definition("hitl_tool")}
    return rc


@pytest.mark.usefixtures("isolated_storage")
async def test_approving_a_held_call_runs_it_before_anything_else_is_written() -> None:
    """批准停在审批上的调用：不写成消息、不经模型，直接去执行原调用；占位推到 running（再点一次会被拒）。
    先到的消息留在 mailbox，执行完再并入。"""
    decision = _decision("approve")
    letter = _agent_message(4)
    rc = _held_rc({4: letter, 5: decision})
    rc.mailbox.post(letter)
    rc.mailbox.post(decision)
    context = _Context(placeholder=ToolMessageMetadata(status="pending", display_data={"kind": "card"}))

    result = await _prepare(rc, context)

    assert result["next_node"] == ReactRoute.TOOLS
    assert result["batch"].approved and result["batch"].calls == [_CALL]
    assert context.added == []
    assert context.placeholder is not None and context.placeholder.status == "running"
    assert rc.mailbox.ordered() == [letter]


@pytest.mark.usefixtures("isolated_storage")
async def test_rejecting_a_held_call_goes_to_the_model() -> None:
    decision = _decision("reject")
    rc = _held_rc({5: decision})
    rc.mailbox.post(decision)
    context = _Context(placeholder=ToolMessageMetadata(status="pending"))

    result = await _prepare(rc, context)

    assert result["next_node"] == ReactRoute.MODEL
    assert len(context.added) == 1
    assert context.placeholder is not None and context.placeholder.status == "completed"


@pytest.mark.usefixtures("isolated_storage")
@pytest.mark.parametrize("status", ["cancelled", "running", "completed"])
async def test_a_late_approval_never_runs_the_call(status: str) -> None:
    """批准到达时调用已作废、正在执行或已做完：只确认，不执行。"""
    decision = _decision("approve")
    rc = _held_rc({5: decision})
    rc.mailbox.post(decision)
    context = _Context(placeholder=ToolMessageMetadata(status=status))

    result = await _prepare(rc, context)

    assert result["next_node"] == ReactRoute.MODEL
    assert context.added == [] and context.updated == []


async def test_an_approved_call_runs_with_the_approval_and_does_not_yield_to_new_input() -> None:
    """用户点了允许、紧接着又发消息：命令照跑，消息下一步再处理——他已经就这次调用作出了决定。"""
    executor = _Executor()
    rc = _batch_rc(executor)
    rc.mailbox.post(_user_message(9))

    [observation] = await run_batch(
        rc, [ToolCall(tool_name="held_tool", arguments="{}", call_id="c1")], approved=True
    )

    assert observation.status == "success"
    assert [context.user_approved for context in executor.contexts] == [True]


@pytest.mark.usefixtures("isolated_storage")
def test_the_result_of_an_approved_call_is_appended_and_the_placeholder_text_stays() -> None:
    """结果追加成带调用 id 的消息，占位只改卡片：改写历史行会让请求前缀分叉，模型也看不到新结果。"""
    from app.core.workflow.nodes import tool_observation_projection as projection

    context = _Context(placeholder=ToolMessageMetadata(status="running"))
    observation = tool_success(
        "hitl_tool", "exit code: 0", tool_call_id="call-hitl", display_data={"kind": "terminal-result"}
    )
    with execution_scope(_held_rc({}), context):
        projection.settle_observations(ToolBatch(observations=[observation], approved=True), step_id="step-1")

    [row] = context.added
    assert row["message"]["role"] == "user"
    assert 'tool_call_id="call-hitl"' in row["message"]["content"] and "exit code: 0" in row["message"]["content"]
    [(_, written)] = context.updated
    assert (written.status, written.display_data) == ("completed", {"kind": "terminal-result"})


@pytest.mark.usefixtures("isolated_storage")
async def test_reply_decision_settles_the_placeholder_with_the_answer(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """``reply`` 类没有执行结果：并入决定的同一事务把占位推到 completed，载荷并进展示数据。"""
    emitted: list[Any] = []
    monkeypatch.setattr(prepare_input_node, "emit", emitted.append)
    decision = SessionMessage.of(
        DecisionBody(
            tool_call_id="call-hitl",
            tool_name="hitl_tool",
            decision="approve",
            data={"answers": {"Q?": "A"}},
            reply='The user answered: "Q?"="A".',
        ),
        message_id=5,
    )
    rc = _prepare_rc({5: decision})
    rc.mailbox.post(decision)
    context = _Context(
        placeholder=ToolMessageMetadata(status="pending", display_data={"kind": "probe"})
    )

    await _prepare(rc, context)

    [written] = context.added
    assert 'The user answered: "Q?"="A".' in written["message"]["content"]
    assert "decision: approve" not in written["message"]["content"]
    [(call_id, metadata)] = context.updated
    assert (call_id, metadata.status) == ("call-hitl", "completed")
    assert metadata.display_data == {
        "kind": "probe",
        "decision": "approve",
        "answers": {"Q?": "A"},
    }
    [db] = context.update_sessions
    assert db is not None
    [event] = emitted
    assert (event.status, event.result.display_data) == ("completed", metadata.display_data)


@pytest.mark.usefixtures("isolated_storage")
@pytest.mark.parametrize("status", ["completed", "cancelled"])
async def test_late_reply_decision_is_acked_but_not_written(status: str) -> None:
    """决定入口校验通过不代表并入时仍在等待：占位已结算（已作答、已作废）的决定只确认、不交给模型。"""
    decision = _decision("approve")
    rc = _prepare_rc({5: decision})
    rc.mailbox.post(decision)
    context = _Context(placeholder=ToolMessageMetadata(status=status))

    result = await _prepare(rc, context)

    assert result["next_node"] == ReactRoute.MODEL
    assert context.added == [] and context.updated == []


# ---------------------------------------------------------------------------
# context：跨 Run 找回原调用；只替换展示 metadata
# ---------------------------------------------------------------------------


def test_context_finds_call_and_updates_only_tool_result_metadata() -> None:
    from app.core.context.context_entry import ContextEntry
    from app.core.context.runtime_message_context_manager import RuntimeMessageContextManager

    replaced: list[Any] = []
    manager = RuntimeMessageContextManager.__new__(RuntimeMessageContextManager)
    manager._used_call_ids = set()
    manager._response_call_ids = {}
    manager._response_call_offsets = []
    manager.current_session_id = 1
    manager.context_store = SimpleNamespace(
        replace_message=lambda record, **_kw: replaced.append(record)
    )
    placeholder = {"role": "tool", "tool_call_id": "call-hitl", "content": "awaiting"}
    manager._entries = [
        ContextEntry({"role": "assistant", "content": None, "tool_calls": [_CALL]}, 1, 3, turn=1),
        ContextEntry(placeholder, 1, 4, metadata=ToolMessageMetadata(status="pending"), turn=1),
        ContextEntry({"role": "user", "content": "later"}, 2, 5, turn=1),
    ]

    assert manager.find_tool_call("call-hitl") == _CALL
    assert manager.find_tool_call("missing") is None

    written = manager.update_tool_result_metadata(
        "call-hitl", ToolMessageMetadata(status="completed")
    )
    [record] = replaced
    assert (record.sequence, record.run_id, record.message) == (4, 1, placeholder)
    assert written.status == "completed"
    with pytest.raises(KeyError):
        manager.update_tool_result_metadata("missing", ToolMessageMetadata(status="completed"))


def test_decision_result_without_display_keeps_the_placeholder_card() -> None:
    """结果不带展示数据时沿用占位的：HITL 卡片由占位决定。"""
    from app.core.context.context_entry import ContextEntry
    from app.core.context.runtime_message_context_manager import RuntimeMessageContextManager

    manager = RuntimeMessageContextManager.__new__(RuntimeMessageContextManager)

    manager._used_call_ids = set()

    manager._response_call_ids = {}
    manager._response_call_offsets = []
    manager.current_session_id = 1
    manager.context_store = SimpleNamespace(replace_message=lambda _record, **_kw: None)
    manager._entries = [
        ContextEntry(
            {"role": "tool", "tool_call_id": "call-hitl", "content": "awaiting"},
            1,
            4,
            metadata=ToolMessageMetadata(status="pending", display_data={"kind": "probe"}),
            turn=1,
        ),
    ]

    written = manager.update_tool_result_metadata(
        "call-hitl", ToolMessageMetadata(status="completed")
    )

    assert (written.status, written.display_data) == ("completed", {"kind": "probe"})


# ---------------------------------------------------------------------------
# 等用户回应的决定（提问）：用户说了别的话就作废
# ---------------------------------------------------------------------------


def _user_input(message_id: int = 7) -> SessionMessage:
    body = UserInputBody(
        text="换个做法",
        launch=RunLaunch(model_config_id="test/m1"),
        presentation=UserInputPresentation(text="换个做法"),
    )
    return SessionMessage.of(body, message_id=message_id)


def _question_rc(acked: dict[int, SessionMessage]):
    return _prepare_rc(acked)


@pytest.fixture
def expiry_events(monkeypatch: pytest.MonkeyPatch) -> list[Any]:
    events: list[Any] = []
    monkeypatch.setattr(decision_expiry, "emit", events.append)
    return events


@pytest.mark.usefixtures("isolated_storage")
async def test_new_user_message_expires_the_pending_question_and_tells_the_model(
    expiry_events: list[Any],
) -> None:
    """用户没答、直接发了消息：提问作废为「未作答」，通知排在这条消息前面写入。"""
    message = _user_input()
    rc = _question_rc({7: message})
    rc.mailbox.post(message)
    context = _Context(placeholder=ToolMessageMetadata(status="pending"))

    await _prepare(rc, context)

    [(call_id, metadata)] = context.updated
    assert (call_id, metadata.status, metadata.cancel_reason) == ("call-hitl", "cancelled", "未作答")
    [event] = expiry_events
    assert (event.tool_call_id, event.status) == ("call-hitl", "cancelled")
    notice, written = context.added
    assert "The user did not decide on your call call-hitl" in notice["message"]["content"]
    assert "They sent a new message instead" in notice["message"]["content"]
    assert "换个做法" in str(written["message"]["content"])


@pytest.mark.usefixtures("isolated_storage")
async def test_a_message_arriving_after_the_judgement_waits_for_the_next_step(
    expiry_events: list[Any], monkeypatch: pytest.MonkeyPatch
) -> None:
    """判完作废之后才投进来的用户输入不在这一步写下：写了它，它取代的提问、审批就还挂着、还能点。下一步两件事一起做。"""
    early, late = _agent_message(4), _user_message(9)
    rc = _question_rc({4: early, 9: late})
    rc.mailbox.post(early)
    context = _Context(placeholder=ToolMessageMetadata(status="pending"))
    judge = prepare_input_node.request_notices

    def then_the_user_speaks(step_id: str):
        notices = judge(step_id)
        rc.mailbox.post(late)
        return notices

    monkeypatch.setattr(prepare_input_node, "request_notices", then_the_user_speaks)
    await _prepare(rc, context)
    assert "审查完成" in str(context.added) and "顺便看看" not in str(context.added)
    assert context.updated == []

    await _prepare(rc, context)
    assert "顺便看看" in str(context.added)
    assert [call_id for call_id, _ in context.updated] == ["call-hitl"]


@pytest.mark.usefixtures("isolated_storage")
async def test_answer_queued_before_the_message_still_counts(expiry_events: list[Any]) -> None:
    """决定在先：提问结算为已作答，随后的消息照常开新回合，没有可作废的提问。"""
    decision, message = _decision("approve"), _user_input()
    rc = _question_rc({5: decision, 7: message})
    rc.mailbox.post(decision)
    rc.mailbox.post(message)
    context = _Context(placeholder=ToolMessageMetadata(status="pending"))

    await _prepare(rc, context)

    assert [metadata.status for _, metadata in context.updated] == ["completed"]
    assert expiry_events == []
    assert len(context.added) == 2  # 决定与用户消息，没有作废通知


@pytest.mark.usefixtures("isolated_storage")
async def test_answer_queued_after_the_message_is_dropped(expiry_events: list[Any]) -> None:
    """消息在先：提问先作废，随后并入的决定发现占位已不在等待，只确认、不写入。"""
    message, decision = _user_input(), _decision("approve", message_id=9)
    rc = _question_rc({7: message, 9: decision})
    rc.mailbox.post(message)
    rc.mailbox.post(decision)
    context = _Context(placeholder=ToolMessageMetadata(status="pending"))

    await _prepare(rc, context)

    assert [metadata.status for _, metadata in context.updated] == ["cancelled"]
    assert len(context.added) == 2  # 作废通知与用户消息
    assert all("<user_decision" not in str(row["message"]["content"]) for row in context.added)


@pytest.mark.usefixtures("isolated_storage")
async def test_a_message_from_another_agent_does_not_expire_the_question(
    monkeypatch: pytest.MonkeyPatch, expiry_events: list[Any]
) -> None:
    """子 Agent 的汇报、别的会话发来的消息与用户答不答无关：提问照常等回答，不通知模型。

    它们同样会开启回合；曾经只要是开回合的输入就作废提问，卡片会在用户没操作时消失。
    """
    monkeypatch.setattr(prepare_input_node, "emit", lambda _event: None)
    body = AgentMessageBody(
        text="审查完成",
        launch=RunLaunch(model_config_id="test/m1"),
        source=MessageSource(session_id=9, name="审查"),
    )
    message = SessionMessage.of(body, message_id=7)
    rc = _question_rc({7: message})
    rc.mailbox.post(message)
    context = _Context(placeholder=ToolMessageMetadata(status="pending"))

    await _prepare(rc, context)

    assert context.updated == [] and expiry_events == []
    [written] = context.added
    assert "审查完成" in str(written["message"]["content"])


@pytest.mark.usefixtures("isolated_storage")
def test_asking_again_keeps_only_the_new_question(expiry_events: list[Any]) -> None:
    """模型又问了一次：``keep`` 里的新调用不动，更早的作废。"""

    class _Two(_Context):
        def awaiting_decision_calls(self) -> list[tuple[str, str]]:
            return [("call-old", "hitl_tool"), ("call-new", "hitl_tool")]

    rc = _question_rc({})
    context = _Two(placeholder=ToolMessageMetadata(status="pending"))

    with execution_scope(rc, context):
        expired = decision_expiry.expire_decisions(step_id="step-1", keep=frozenset({"call-new"}))

    assert expired == ["call-old"]
    assert [call_id for call_id, _ in context.updated] == ["call-old"]


@pytest.mark.usefixtures("isolated_storage")
@pytest.mark.parametrize(("asks", "expired"), [(True, ["call-old"]), (False, [])])
def test_only_a_repeated_question_replaces_the_pending_one(
    asks: bool, expired: list[str], expiry_events: list[Any]
) -> None:
    """再问一次取代同一个提问工具的旧提问；两次审批是两件事，提问与审批也互不取代。"""
    from app.core.workflow.nodes import tool_observation_projection as projection

    class _Pending(_Context):
        def awaiting_decision_calls(self) -> list[tuple[str, str]]:
            return [("call-old", "hitl_tool"), ("call-other", "other_tool"), ("call-new", "hitl_tool")]

    rc = _question_rc({})
    rc.tool_definitions = {"hitl_tool": _definition("hitl_tool", hitl=asks)}
    context = _Pending(placeholder=ToolMessageMetadata(status="pending"))
    with execution_scope(rc, context):
        projection.settle_observations(
            ToolBatch(observations=[tool_awaiting_decision("hitl_tool", "call-new")]), step_id="step-1"
        )

    assert [call_id for call_id, _ in context.updated] == expired


def test_context_lists_the_calls_still_awaiting_the_user() -> None:
    """作废与未了结事项提醒都要问 context：哪些调用还在等用户。"""
    from app.core.context.context_entry import ContextEntry
    from app.core.context.runtime_message_context_manager import RuntimeMessageContextManager

    def tool_row(call_id: str, status: str, **metadata: Any) -> ContextEntry:
        return ContextEntry(
            {"role": "tool", "tool_call_id": call_id, "content": "awaiting"},
            1,
            4,
            metadata=ToolMessageMetadata(status=status, **metadata),
            turn=1,
        )

    def call(call_id: str) -> dict[str, Any]:
        return {**_CALL, "id": call_id}

    manager = RuntimeMessageContextManager.__new__(RuntimeMessageContextManager)
    calls = [call("call-hitl"), call("call-done"), call("call-inherited")]
    manager._entries = [
        ContextEntry({"role": "assistant", "content": None, "tool_calls": calls}, 1, 3, turn=1),
        tool_row("call-hitl", "pending"),
        tool_row("call-done", "completed"),
        # 继承来的副本（没有本地 Run）不能作出决定，不算在等。
        ContextEntry(
            {"role": "tool", "tool_call_id": "call-inherited", "content": "awaiting"},
            None,
            5,
            metadata=ToolMessageMetadata(status="pending"),
            turn=1,
        ),
    ]

    assert manager.awaiting_decision_calls() == [("call-hitl", "hitl_tool")]
