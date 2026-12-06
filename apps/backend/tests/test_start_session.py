# ruff: noqa: F811 - ``derived`` 夹具从 test_reporting 导入后作参数
"""``start_session``：Agent 提议、用户点开始，开出的会话归用户、向提议方汇报。

真实 actor、ReAct、工具检索与执行、开出会话的服务方法、派生汇报、撤回与隔离 SQLite；模型是按输入路由的
确定性替身。验证这条能力成立的几件事：提议当场返回、不建会话；点开始才开出（带上下文或全新），重复点击
是同一个；开出的会话跑完向提议方汇报；它不是派生会话，撤回提议所在的回合不收回它；回合被撤回的提议不能再开。
"""

import asyncio

import pytest

from app.assistant_transport.service.assistant_transport_service import AssistantTransportService
from app.models.session.session_command_errors import SessionCommandConflictError
from app.models.session.session_kind import SessionType
from app.service import depends
from tests.model_fixtures import stream_frames
from tests.test_reporting import (  # noqa: F401 - derived 是夹具
    _call,
    _runs,
    _send,
    _settle,
    _until,
    derived,
)

SIDE_TASK = "side-task"
SIDE_BACKGROUND = (
    "The main line is refactoring the callers and already ruled out a.py; this side line only "
    "looks at b.py and must not touch the main line's files."
)


class _ProposingModel:
    """提议方：先取 ``start_session`` 的定义，再提议，然后答复；读到汇报再答一次。开出的会话：答完任务。"""

    def __init__(self, context: str, initiation: str = "own_initiative") -> None:
        self.context = context
        self.initiation = initiation
        # 开出的会话在这里等放行（夹具收尾时也会放行）；默认不挡。
        self.child_gate = asyncio.Event()
        self.child_gate.set()
        self.started_inputs: list[str] = []

    async def stream(self, messages, *, tools):
        inputs = [str(m.get("content")) for m in messages if m["role"] == "user"]
        tools_done = [m for m in messages if m["role"] == "tool"]
        if any(SIDE_TASK in text and 'relation="started"' in text for text in inputs):
            self.started_inputs = inputs
            await self.child_gate.wait()
            frames = stream_frames([{"content": "side done"}])
        elif any("report=" in text for text in inputs):
            frames = stream_frames([{"content": "parent saw report"}])
        elif not tools_done:
            call = _call("call-search", "tool_search", {"query": "select:start_session"})
            frames = stream_frames(
                [{"content": "the side issue lives in b.py"}, {"tool_calls": [call]}],
                finish_reason="tool_calls",
            )
        elif len(tools_done) == 1:
            args = {
                "title": "侧线",
                "message": SIDE_TASK,
                "context": self.context,
                "initiation": self.initiation,
            }
            if self.context == "fresh":
                args["background"] = SIDE_BACKGROUND
            call = _call("call-propose", "start_session", args)
            frames = stream_frames([{"tool_calls": [call]}], finish_reason="tool_calls")
        else:
            frames = stream_frames([{"content": "proposed"}])
        for frame in frames:
            yield frame

    async def close(self):
        pass


async def _proposed(derived, context: str) -> None:
    derived.model = _ProposingModel(context)
    _send(derived.parent.id, derived.model_config.id, "start")
    await _until(derived.parent.id, lambda: _last_output(derived.parent.id) == "proposed")
    await _settle(derived.parent.id)


def _last_output(session_id: int) -> str | None:
    runs = _runs(session_id)
    return runs[-1].final_output if runs else None


def _start():
    return depends.get_session_proposal_service().start_proposed


@pytest.mark.parametrize("context", ["fork", "fresh"])
async def test_a_started_session_belongs_to_the_user_and_reports_to_the_proposer(derived, context):
    await _proposed(derived, context)
    sessions = depends.get_session_service()
    # 提议本身不建会话：工作区里还只有提议方。
    assert sessions.list_sessions_for_workspace(derived.parent.workspace_id) == [
        sessions.get_session(derived.parent.id)
    ]

    started = await asyncio.to_thread(_start(), derived.parent.id, "call-propose")
    again = await asyncio.to_thread(_start(), derived.parent.id, "call-propose")
    assert again.id == started.id
    assert [s.id for s in depends.get_session_crud().list_started_by(derived.parent.id)] == [started.id]

    assert started.extra.started_by.session_id == derived.parent.id
    # 两种开法都挂在提议方下面（侧栏树）。
    assert started.extra.sidebar_parent_session_id == derived.parent.id
    assert started.deriver_session_id is None and started.report_to() == derived.parent.id
    assert not started.unstarted
    if context == "fork":
        assert started.session_type == SessionType.USER_FORK
        assert started.extra.fork.source_session_id == derived.parent.id
        assert depends.get_conversation_state_service().get_state(started.id)["lineage"]["fork"]["sourceSessionId"] == (
            derived.parent.id
        )
    else:
        assert started.session_type == SessionType.USER and started.extra.fork is None

    await _until(started.id, lambda: _runs(started.id) and _runs(started.id)[-1].status == "completed")
    await _until(derived.parent.id, lambda: _last_output(derived.parent.id) == "parent saw report")
    await _settle(started.id, derived.parent.id)
    assert _runs(started.id)[-1].final_output == "side done"
    # 带上下文时，提议方在这一回合里说过的话也在；全新会话只有任务说明与身份声明。
    rows = depends.get_session_context_crud().get(started.id)
    contents = [str(r.message.get("content")) for r in rows]
    assert ("the side issue lives in b.py" in contents) == (context == "fork")
    assert any("started from a proposal made in session" in text for text in contents)
    # 全新会话没有继承的对话：背景在前、任务在后，同一条任务说明（提议方以用户身份交代的工作）；带上下文的不带背景。
    briefs = [text for text in contents if SIDE_TASK in text and 'relation="started"' in text]
    assert len(briefs) == 1
    if context == "fresh":
        assert briefs[0].index("Background (from session") < briefs[0].index("Task:\n" + SIDE_TASK)
    else:
        assert SIDE_BACKGROUND not in briefs[0]
    # 身份声明（两种开法同一份职责）：只做本任务、结论写在最前、卡住时问提议方一次、用户可以直接对话。
    identity = next(text for text in contents if "started from a proposal made in session" in text)
    assert "lead it with the outcome" in identity and "ask it one short question" in identity

    state = depends.get_conversation_state_service().get_state(derived.parent.id)
    assert state["lineage"]["startedSessions"] == [{"toolCallId": "call-propose", "sessionId": started.id}]
    # 被开出的会话页：头部「由〈提议方〉开出」，任务说明是带来源的用户消息（实时与冷重建一致），正文就是模型读的那段。
    for started_state in (_state_of(started.id), _state_of(started.id, cold=True)):
        assert started_state["lineage"]["startedBy"] == {"sessionId": derived.parent.id, "title": derived.parent.title}
        [brief] = [m for m in started_state["messages"] if m["origin"] is not None]
        assert brief["origin"] == {"sessionId": derived.parent.id, "name": derived.parent.title, "relation": "started"}
        assert SIDE_TASK in brief["parts"][0]["text"]
        assert ("Background (from session" in brief["parts"][0]["text"]) == (context == "fresh")


async def test_withdrawing_the_proposing_turn_keeps_the_started_session(derived):
    """开出的会话不是派生：撤回提议所在的回合不收回它，提议方也不能停它。"""
    await _proposed(derived, "fresh")
    derived.model.child_gate.clear()  # 开出的会话停在模型里：撤回时它正在跑
    started = await asyncio.to_thread(_start(), derived.parent.id, "call-propose")
    await _until(started.id, lambda: _runs(started.id) and _runs(started.id)[-1].status == "running")
    assert depends.get_session_service().list_derived_sessions(derived.parent.id) == []

    target = depends.get_session_context_service().latest_user_input(derived.parent.id)
    await AssistantTransportService().withdraw(derived.parent.id, target.message_id)
    parent_runs = len(_runs(derived.parent.id))
    derived.model.child_gate.set()
    await _until(started.id, lambda: _runs(started.id)[-1].status == "completed")
    await _settle(started.id, derived.parent.id)
    # 它照常跑完、照常归用户。提议方那一回合撤回了：不交汇报、不开提议方的新 Run（用户撤回之后它不该自己
    # 动起来），只留一条不唤醒的短通知，用户改了说法重发时它知道这件事已有会话做完，不会再做一遍。
    assert _runs(started.id)[-1].final_output == "side done"
    assert depends.get_session_service().get_session(started.id).extra.recalled_through_run_id is None
    assert len(_runs(derived.parent.id)) == parent_runs
    [held] = depends.get_session_message_queue().pending_nowait(derived.parent.id)
    assert held.body.notice_kind == "withdrawn_proposal_settled"
    assert f"Session {started.id} (" in held.body.content and "side done" not in held.body.content


async def test_a_proposal_in_a_withdrawn_turn_cannot_be_started(derived):
    await _proposed(derived, "fork")
    target = depends.get_session_context_service().latest_user_input(derived.parent.id)
    await AssistantTransportService().withdraw(derived.parent.id, target.message_id)

    with pytest.raises(SessionCommandConflictError) as raised:
        await asyncio.to_thread(_start(), derived.parent.id, "call-propose")
    assert raised.value.code == "PROPOSAL_UNAVAILABLE"
    assert depends.get_session_crud().list_started_by(derived.parent.id) == []


async def test_read_only_sessions_never_get_start_session(derived):
    """提议要用户点开始：只读会话（委派子 Agent）的工具面与准入里都没有它。"""
    from app.common.config.configuration import get_tool_registry
    from app.core.tool.multi_agent.session_tool_scope import banned_tools

    definitions = get_tool_registry().get_all_definitions()
    assert "start_session" in banned_tools(SessionType.DELEGATED, 1, definitions)
    assert "start_session" not in banned_tools(SessionType.USER, 0, definitions)


LONG_BACKGROUND = "x" * 80


@pytest.mark.parametrize(
    ("context", "background", "accepted"),
    [("fresh", LONG_BACKGROUND, True), ("fresh", None, False), ("fresh", "  ", False),
     ("fresh", "too short to help", False), ("fork", None, True), ("fork", LONG_BACKGROUND, False),
     # strict schema 下模型省略不了字段，常把「不填」写成 ""：等于 null；纯空白不是不填，按「填了」拒绝。
     ("fork", "", True), ("fork", "  ", False)],
)
def test_background_comes_with_a_fresh_proposal_only(context, background, accepted):
    """全新会话只有任务说明与背景，背景必填且不少于 80 字；带上下文的看得到整段对话，背景省略（与历史重复）。"""
    from pydantic import ValidationError

    from app.core.tool.session_management.args.start_session_args import StartSessionArgs

    args = {"title": "侧线", "message": "do it", "context": context, "initiation": "own_initiative"}
    if background is not None:
        args["background"] = background
    if accepted:
        StartSessionArgs.model_validate(args)
    else:
        with pytest.raises(ValidationError, match="background: "):
            StartSessionArgs.model_validate(args)


class _EmptyBackgroundModel(_ProposingModel):
    """提议方把 fork 的 background 填成 ``""``（模型省略不了字段时的常见写法）。"""

    async def stream(self, messages, *, tools):
        if len([m for m in messages if m["role"] == "tool"]) == 1:
            args = {"title": "侧线", "message": SIDE_TASK, "context": "fork",
                    "initiation": "own_initiative", "background": ""}
            for frame in stream_frames([{"tool_calls": [_call("call-propose", "start_session", args)]}],
                                    finish_reason="tool_calls"):
                yield frame
            return
        async for frame in super().stream(messages, tools=tools):
            yield frame


async def test_an_empty_fork_background_is_no_background(derived):
    """空串在参数边界就成了 null：任务说明没有空的背景段，开出会话的快照照常可读。"""
    derived.model = _EmptyBackgroundModel("fork")
    _send(derived.parent.id, derived.model_config.id, "start")
    await _until(derived.parent.id, lambda: _last_output(derived.parent.id) == "proposed")
    await _settle(derived.parent.id)
    started = await asyncio.to_thread(_start(), derived.parent.id, "call-propose")
    await _until(started.id, lambda: _runs(started.id) and _runs(started.id)[-1].status == "completed")
    await _settle(started.id, derived.parent.id)

    assert not any("Background (from session" in text for text in derived.model.started_inputs)
    snapshot = depends.get_conversation_state_service().get_state(started.id)
    [brief] = [m for m in snapshot["messages"] if m["origin"] is not None]
    assert "Background (from session" not in brief["parts"][0]["text"]


def test_initiation_is_required_and_closed():
    """谁要开它没有默认值：每次调用都得二选一。"""
    from pydantic import ValidationError

    from app.core.tool.session_management.args.start_session_args import StartSessionArgs

    base = {"title": "侧线", "message": "do it", "context": "fork"}
    for bad in ({}, {"initiation": "offer"}):
        with pytest.raises(ValidationError):
            StartSessionArgs.model_validate({**base, **bad})
    StartSessionArgs.model_validate({**base, "initiation": "user_asked"})


@pytest.mark.parametrize("context", ["fork", "fresh"])
async def test_a_user_asked_session_starts_inside_the_call(derived, context):
    """用户要求的在调用里就开出：工具结果带会话 id，没有「开始」这一步；带上下文时复制到这次调用为止
    （含本回合）；它同样归用户、跑完汇报回发起方。"""
    derived.model = _ProposingModel(context, initiation="user_asked")
    _send(derived.parent.id, derived.model_config.id, "start")
    sessions = depends.get_session_crud()
    await _until(derived.parent.id, lambda: len(sessions.list_started_by(derived.parent.id)) == 1)
    [started] = sessions.list_started_by(derived.parent.id)
    assert started.extra.started_by.tool_call_id == "call-propose"
    assert started.report_to() == derived.parent.id and started.deriver_session_id is None

    await _until(started.id, lambda: _runs(started.id) and _runs(started.id)[-1].status == "completed")
    await _until(derived.parent.id, lambda: _last_output(derived.parent.id) == "parent saw report")
    await _settle(started.id, derived.parent.id)
    rows = depends.get_session_context_crud().get(derived.parent.id)
    [result] = [r for r in rows if r.message["role"] == "tool" and r.message["tool_call_id"] == "call-propose"]
    assert f'"session_id":{started.id}' in str(result.message["content"])
    assert "runs on its own" in str(result.message["content"])
    contents = [str(r.message.get("content")) for r in depends.get_session_context_crud().get(started.id)]
    assert ("the side issue lives in b.py" in contents) == (context == "fork")
    # 再「点一次开始」也是同一个：两种发起方式按同一次调用判重。
    again = await asyncio.to_thread(_start(), derived.parent.id, "call-propose")
    assert again.id == started.id
    state = depends.get_conversation_state_service().get_state(derived.parent.id)
    assert state["lineage"]["startedSessions"] == [{"toolCallId": "call-propose", "sessionId": started.id}]


def _state_of(session_id: int, *, cold: bool = False) -> dict:
    states = depends.get_conversation_state_service()
    return states._rebuild(session_id) if cold else states.get_state(session_id)


def _proposal_part(session_id: int, *, cold: bool = False) -> dict:
    states = depends.get_conversation_state_service()
    state = states._rebuild(session_id) if cold else states.get_state(session_id)
    return next(
        part
        for message in state["messages"]
        for part in message["parts"]
        if part.get("type") == "tool-call" and part["toolCallId"] == "call-propose"
    )


async def test_a_dismissed_proposal_cannot_be_started_and_shows_its_outcome(derived):
    """不要了：之后不能再开（也不能在这里做）；结局投影到卡片，实时与冷重建一致；重复不要是同一个结果。"""
    from app.assistant_transport.request import ProposalHereRequest

    await _proposed(derived, "fork")
    proposals = depends.get_session_proposal_service()
    assert "proposalOutcome" not in _proposal_part(derived.parent.id)
    await asyncio.to_thread(proposals.dismiss, derived.parent.id, "call-propose")
    await asyncio.to_thread(proposals.dismiss, derived.parent.id, "call-propose")

    assert _proposal_part(derived.parent.id)["proposalOutcome"] == "dismissed"
    assert _proposal_part(derived.parent.id, cold=True)["proposalOutcome"] == "dismissed"
    with pytest.raises(SessionCommandConflictError, match="已经处理过"):
        await asyncio.to_thread(_start(), derived.parent.id, "call-propose")
    with pytest.raises(SessionCommandConflictError):
        await AssistantTransportService().do_proposal_here(
            derived.parent.id, "call-propose", ProposalHereRequest(modelConfigId=derived.model_config.id)
        )
    assert depends.get_session_crud().list_started_by(derived.parent.id) == []


async def test_doing_a_proposal_here_sends_one_user_message_and_closes_it(derived):
    """在这里做：本会话收到一条「在这里做」的用户消息并开出新 Run；结局与消息同一事务，之后不能开始、不能再做一次。
    消息只给模型：去向由卡片显示，实时投影与冷重建都不画这条用户消息，撤回也不以它为目标。"""
    from app.assistant_transport.request import ProposalHereRequest

    await _proposed(derived, "fresh")
    before = len(_runs(derived.parent.id))
    request = ProposalHereRequest(modelConfigId=derived.model_config.id)
    await AssistantTransportService().do_proposal_here(derived.parent.id, "call-propose", request)
    await _until(derived.parent.id, lambda: len(_runs(derived.parent.id)) == before + 1)
    await _settle(derived.parent.id)

    assert _proposal_part(derived.parent.id)["proposalOutcome"] == "done_here"
    assert _proposal_part(derived.parent.id, cold=True)["proposalOutcome"] == "done_here"
    inputs = [
        str(r.message.get("content"))
        for r in depends.get_session_context_crud().get(derived.parent.id)
        if r.message["role"] == "user"
    ]
    assert sum("在这里做：「侧线」" in text for text in inputs) == 1
    states = depends.get_conversation_state_service()
    for state in (states.get_state(derived.parent.id), states._rebuild(derived.parent.id)):
        shown = [
            part.get("text", "")
            for message in state["messages"]
            if message["role"] == "user"
            for part in message["parts"]
        ]
        assert not any("在这里做" in text for text in shown)
    latest = depends.get_session_context_service().latest_user_input(derived.parent.id)
    assert latest is None or "在这里做" not in str(latest.message.get("content"))
    with pytest.raises(SessionCommandConflictError):
        await AssistantTransportService().do_proposal_here(derived.parent.id, "call-propose", request)
    with pytest.raises(SessionCommandConflictError):
        await asyncio.to_thread(_start(), derived.parent.id, "call-propose")


async def test_a_started_proposal_cannot_be_dismissed(derived):
    await _proposed(derived, "fork")
    await asyncio.to_thread(_start(), derived.parent.id, "call-propose")
    with pytest.raises(SessionCommandConflictError):
        await asyncio.to_thread(
            depends.get_session_proposal_service().dismiss, derived.parent.id, "call-propose"
        )


async def test_start_and_dismiss_racing_settle_on_exactly_one(derived):
    """同时点开始与 ✕：写事务排定先后，恰好一个成功；不会既开出会话又记成不要了。"""
    await _proposed(derived, "fork")
    proposals = depends.get_session_proposal_service()
    results = await asyncio.gather(
        asyncio.to_thread(_start(), derived.parent.id, "call-propose"),
        asyncio.to_thread(proposals.dismiss, derived.parent.id, "call-propose"),
        return_exceptions=True,
    )
    failures = [r for r in results if isinstance(r, SessionCommandConflictError)]
    assert len(failures) == 1
    started = depends.get_session_crud().list_started_by(derived.parent.id)
    outcome = _proposal_part(derived.parent.id, cold=True).get("proposalOutcome")
    assert (len(started), outcome) in {(1, None), (0, "dismissed")}
    if started:
        await _settle(started[0].id, derived.parent.id)


async def test_deleting_a_started_session_refreshes_the_proposers_card(derived):
    """开出的会话删掉后，提议方快照的 lineage.startedSessions 随之刷新，卡片回到「开始」；这次提议可以再开。"""
    await _proposed(derived, "fresh")
    started = await asyncio.to_thread(_start(), derived.parent.id, "call-propose")
    await _until(started.id, lambda: _runs(started.id) and _runs(started.id)[-1].status == "completed")
    await _until(derived.parent.id, lambda: _last_output(derived.parent.id) == "parent saw report")
    await _settle(started.id, derived.parent.id)
    states = depends.get_conversation_state_service()
    assert states.get_state(derived.parent.id)["lineage"]["startedSessions"] != []

    await depends.get_session_service().delete_session_tree(started.id)
    assert states.get_state(derived.parent.id)["lineage"]["startedSessions"] == []
    again = await asyncio.to_thread(_start(), derived.parent.id, "call-propose")
    assert again.id != started.id
    await _until(again.id, lambda: _runs(again.id) and _runs(again.id)[-1].status == "completed")
    await _settle(again.id, derived.parent.id)


async def test_deleting_the_proposer_lifts_its_started_sessions_up_the_tree(derived):
    """开出的会话挂在提议方下面；删掉提议方时它不随之删除，改挂到上一级（这里是根）。"""
    await _proposed(derived, "fresh")
    started = await asyncio.to_thread(_start(), derived.parent.id, "call-propose")
    await _until(started.id, lambda: _runs(started.id) and _runs(started.id)[-1].status == "completed")
    await _until(derived.parent.id, lambda: _last_output(derived.parent.id) == "parent saw report")
    await _settle(started.id, derived.parent.id)
    sessions = depends.get_session_service()
    assert sessions.collect_sidebar_descendant_ids(derived.parent.id) == {started.id}

    await sessions.delete_session_tree(derived.parent.id)
    assert sessions.get_session(started.id).extra.sidebar_parent_session_id is None


async def test_the_proposal_result_says_what_to_do_next_and_lists_other_open_proposals(derived):
    """提议之后的工具反馈：只有用户能开、口头同意时请他点卡片、别等；还挂着别的提议时列出来，不再提一次。"""
    from types import SimpleNamespace

    from app.core.tool.session_management.start_session import StartSessionTool

    await _proposed(derived, "fork")
    proposals = depends.get_session_proposal_service()
    assert proposals.open_proposal_titles(derived.parent.id) == ["侧线"]
    run = _runs(derived.parent.id)[-1]
    context = SimpleNamespace(session_id=derived.parent.id, run_id=run.id, tool_call_id="call-next")
    observation = StartSessionTool().execute(
        title="另一件", message="do it", context="fork", initiation="own_initiative", execution_context=context
    )
    assert "ask them to click Start on the card" in observation.content
    assert 'Also still open: "侧线".' in observation.content

    # 处理掉之后不再列出。
    await asyncio.to_thread(proposals.dismiss, derived.parent.id, "call-propose")
    assert proposals.open_proposal_titles(derived.parent.id) == []
