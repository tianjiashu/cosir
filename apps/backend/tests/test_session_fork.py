"""Real SQLite tests for turn-boundary forks, frozen ownership and transaction boundaries."""

import asyncio
import json
import threading
from contextlib import contextmanager

import pytest
from fastapi import HTTPException
from pydantic import ValidationError
from sqlalchemy import update

from app.api.schemas import ForkSessionRequest
from app.api.sessions_api import fork_session
from app.assistant_transport.projection.snapshot_rebuild import (
    rebuild_snapshot,
)
from app.assistant_transport.state.conversation_state_snapshot import validate_snapshot
from app.common.config.settings import Settings
from app.core.context.tool_call_closure import ContextProtocolError, plan_tool_call_closures
from app.models.errors.request_rejected import RejectionKind
from app.models.message_context.conversation_input import MessageSource
from app.models.message_context.message_metadata.base.message_kinds import TURN_INPUT_KINDS
from app.models.message_context.message_metadata.system_message_metadata import (
    PromptSourceEntry,
    SystemMessageMetadata,
)
from app.models.message_context.message_metadata.tool_message_metadata import (
    BackgroundWork,
    ToolMessageMetadata,
)
from app.models.message_context.message_metadata.user_message_metadata import (
    UserInputPresentation,
    UserMessageMetadata,
)
from app.models.session.session_extra import SessionExtra
from app.models.session.session_fork_errors import SessionForkConflictError
from app.models.session.session_kind import SessionType
from app.service.session.fork_source import _NOT_INHERITED_CONTENT as NOT_INHERITED_CONTENT
from app.service.session.fork_source import ForkSource
from app.service.session.session_service import SessionService
from app.session_runtime.session_runtime_space_registry import session_runtime_spaces
from app.session_runtime.workspace_operation_registry import workspace_operations
from app.storage.model.session_model import SessionModel

# 分叉前 Agent 已看到的一份工作区规则（系统行上的初始基准）。
_SEEN = PromptSourceEntry(fingerprint="fp")


@pytest.fixture
def fork_store(request, monkeypatch):
    """复用真实 SQLite 夹具，并禁止 Fork 接触任何 Session runtime space。"""
    store = request.getfixturevalue("canonical_store")
    service = SessionService.__new__(SessionService)
    service._session = store.sessions
    service._turn = store.runs
    service._session_context_crud = store.contexts
    service._db_factory = store.factory
    store.service = service
    store.context.create_system_prompt(
        store.session.id,
        {"role": "system", "content": "固定系统指令"},
        SystemMessageMetadata(prompt_sources={"workspace_instructions": {"AGENTS.md": _SEEN}}),
    )

    def runtime_access_forbidden(*args, **kwargs):
        raise AssertionError("fork must not access runtime spaces")

    monkeypatch.setattr(session_runtime_spaces, "get_or_create", runtime_access_forbidden)
    # 来源派生出的子会话默认都已了结；挡分叉的用例自己改写。
    monkeypatch.setattr(
        "app.core.orchestration.outstanding_work.OutstandingWork.session_open", lambda session_id: False
    )
    yield store


def _turn_of(store, run, message, metadata, project) -> int:
    """模拟写入方（``RuntimeMessageContextManager._opens_turn``）给夹具行取回合号。

    夹具绕过写入方直接写行，所以在这里按同一规则算：Run 的第一行与用户输入开回合，Agent 消息只在
    本 Run 还没有输入与可见回复时开回合，工具结果属于发起调用的回合，其余行留在当前回合。
    """
    rows = [
        r for r in store.contexts.get(store.session.id, include_in_context=False) if r.sequence > 0
    ]
    current = max((r.turn for r in rows), default=0)
    if message["role"] == "tool":
        # 孤儿结果（用例故意构造的坏数据）没有发起调用，留在当前回合。
        return next(
            (
                r.turn
                for r in reversed(rows)
                if any(
                    c["id"] == message["tool_call_id"] for c in r.message.get("tool_calls") or ()
                )
            ),
            current,
        )
    run_rows = [r for r in rows if r.run_id == run.id]
    if not run_rows:
        return current + 1
    is_input = (
        isinstance(metadata, UserMessageMetadata) and metadata.kind in TURN_INPUT_KINDS and project
    )
    if not is_input:
        return run_rows[-1].turn
    earlier_input = any(
        isinstance(r.metadata, UserMessageMetadata)
        and r.metadata.kind in TURN_INPUT_KINDS
        and r.project_to_transport
        for r in run_rows
    )
    earlier_reply = any(
        r.message["role"] == "assistant"
        and (r.message.get("content") or r.message.get("tool_calls"))
        for r in run_rows
    )
    if (isinstance(metadata, UserMessageMetadata) and metadata.kind == "user_input") or not (earlier_input or earlier_reply):
        return current + 1
    return run_rows[-1].turn


def append(store, run, message, *, metadata=None, message_id=None, include=True, project=True):
    return store.context.append(
        store.session.id,
        run.id,
        message,
        store.context.max_sequence(store.session.id) + 1,
        include,
        metadata,
        message_id=message_id,
        project_to_transport=project,
        turn=_turn_of(store, run, message, metadata, project),
    )


def input_message(store, run, text, kind="user_input"):
    mid = store.context.max_sequence(store.session.id) + 100
    presentation = UserInputPresentation(text=text)
    meta = (
        UserMessageMetadata(
            kind="agent_message",
            presentation=presentation, source=MessageSource(session_id=999, name="Parent")
        )
        if kind == "agent_message"
        else UserMessageMetadata(kind="user_input", presentation=presentation)
    )
    append(store, run, {"role": "user", "content": text}, metadata=meta, message_id=mid)
    return str(mid)


def append_run(store, status):
    run = store.runs.create(store.session.id, status=status)
    run.input_id = input_message(store, run, f"input-{run.id}")
    append(store, run, {"role": "assistant", "content": f"reply-{run.id}"})
    return run


def turn_of_input(store, input_id) -> int:
    """输入所在的回合：它的回复按这个回合号编码。"""
    return next(
        r.turn
        for r in store.contexts.get(store.session.id, include_in_context=False)
        if r.message_id == int(input_id)
    )


def reply_of(store, input_id) -> str:
    """这条输入开启的回合的回复 wire id。"""
    return f"assistant-turn-{turn_of_input(store, input_id)}"


def fork_call(store, input_id):
    return store.service.fork_session(store.session.id, turn=turn_of_input(store, input_id))


def fork(store, input_id):
    """从这条输入的回复往后分叉。"""
    return asyncio.run(fork_call(store, input_id))


def fork_api(store, reply_id):
    return asyncio.run(
        fork_session(store.session.id, ForkSessionRequest(replyMessageId=reply_id), store.service)
    )


def _identity_notice(target) -> str:
    """分支建好时入队的身份声明正文。"""
    from app.service import depends

    [message] = depends.get_session_message_queue().pending_nowait(target.id)
    return message.body.content


def snapshot(store, target):
    state = rebuild_snapshot(
        target,
        store.runs.list_by_session(target.id),
        store.contexts.get(target.id, include_in_context=False),
        {},
    )
    validate_snapshot(state)
    return state


def call(store, run, call_id="fork-call"):
    append(
        store,
        run,
        {
            "role": "assistant",
            "content": "",
            "tool_calls": [
                {
                    "id": call_id,
                    "type": "function",
                    "function": {"name": "delegate_task", "arguments": "{}"},
                }
            ],
        },
    )


def agent_copy(store, run, call_id="fork-call", **kwargs):
    """带上下文的委派：Agent 发起的复制，建出只读的委派会话。"""
    return store.service.delegate_with_context(
        store.session.id,
        run_id=run.id,
        tool_call_id=call_id,
        title=kwargs.pop("title", "Child"),
        derivation_depth=kwargs.pop("derivation_depth", 1),
        terminal_permission_mode="request_approval",
        **kwargs,
    )


@pytest.mark.parametrize("status", ["running", "suspended", "completed", "failed", "cancelled"])
def test_manual_fork_keeps_the_reply_without_executable_runs(fork_store, status):
    s = fork_store
    earlier = append_run(s, "completed")
    append_run(s, status)
    child = fork(s, earlier.input_id)
    assert child.current_run_id is None and s.runs.list_by_session(child.id) == []
    assert [r.message.get("content") for r in s.contexts.get(child.id)] == [
        "固定系统指令",
        f"input-{earlier.id}",
        f"reply-{earlier.id}",
    ]
    state = snapshot(s, child)
    assert state["activity"] is None and len(state["messages"]) == 2
    assert all(m["inherited"] for m in state["messages"])
    assert state["lineage"]["fork"]["sourceSessionId"] == s.session.id


@pytest.mark.parametrize("status", ["completed", "failed", "cancelled"])
def test_latest_reply_is_inherited_once_its_run_settled(fork_store, status):
    s = fork_store
    run = append_run(s, status)
    child = fork(s, run.input_id)
    assert [r.message.get("content") for r in s.contexts.get(child.id)][-1] == f"reply-{run.id}"


@pytest.mark.parametrize("status", ["running", "suspended"])
def test_a_reply_still_in_progress_cannot_fork(fork_store, status):
    s = fork_store
    run = append_run(s, status)
    with pytest.raises(SessionForkConflictError) as caught:
        fork_api(s, reply_of(s, run.input_id))
    assert caught.value.kind is RejectionKind.CONFLICT
    assert caught.value.code == "FORK_TURN_UNSETTLED"


def conversation(state):
    return [p.get("text") or p.get("toolCallId") for m in state["messages"] for p in m["parts"]]


def grouping(state):
    """消息边界：每条消息的角色与它的内容，用来比较两边的回合划分。"""
    return [
        (m["role"], [p.get("text") or p.get("toolCallId") for p in m["parts"]])
        for m in state["messages"]
    ]


def history_with_every_kind_of_turn(s):
    """普通回合、没有输入的唤醒回合、Run 中途并入输入开启的回合、途中收到 Agent 消息的回合。"""
    append_run(s, "completed")
    append_run(s, "completed")
    woken = s.runs.create(s.session.id, status="completed")
    append(
        s,
        woken,
        {"role": "user", "content": "<background_result>"},
        metadata=UserMessageMetadata(kind="background_result", tool_call_id="bg"),
        project=False,
    )
    append(s, woken, {"role": "assistant", "content": "woken reply"})
    run = append_run(s, "completed")
    input_message(s, run, "merged input")
    append(s, run, {"role": "assistant", "content": "reply to merged input"})
    letter = append_run(s, "completed")
    input_message(s, letter, "letter on the way", "agent_message")
    append(s, letter, {"role": "assistant", "content": "reply after letter"})


def test_every_reply_forks_to_exactly_the_conversation_up_to_it(fork_store):
    """fork 切点与快照分组都读行上的回合号；这条契约守着两者对每一种回合都给出同一个边界。"""
    s = fork_store
    history_with_every_kind_of_turn(s)
    state = snapshot(s, s.session)
    assert all(
        m["id"].startswith("assistant-turn-") for m in state["messages"] if m["role"] == "assistant"
    )
    forks = []
    for index, message in enumerate(state["messages"]):
        if message["role"] != "assistant":
            continue
        response = fork_api(s, message["id"])
        child = s.service.get_session(response.session_id)
        assert conversation(snapshot(s, child)) == conversation(
            {"messages": state["messages"][: index + 1]}
        ), message["id"]
        forks.append(child)
    # 回合号随行复制：分支的回合划分与来源一致，同一条回复在两边的 id 相同（都按回合编码），
    # 唤醒开出的回复仍是单独一条，并且同样能再分叉。
    s.session = forks[-1]
    branch = snapshot(s, s.session)
    assert grouping(branch) == grouping(state)
    assert [m["id"] for m in branch["messages"] if m["role"] == "assistant"] == [
        m["id"] for m in state["messages"] if m["role"] == "assistant"
    ]
    assert all(m["inherited"] for m in branch["messages"])
    for index, message in enumerate(branch["messages"]):
        if message["role"] == "assistant":
            refork = s.service.get_session(fork_api(s, message["id"]).session_id)
            assert conversation(snapshot(s, refork)) == conversation(
                {"messages": branch["messages"][: index + 1]}
            ), message["id"]


def test_fork_starts_from_the_launch_of_the_replys_run(fork_store):
    s = fork_store
    first = s.runs.create(s.session.id, status="completed", agent_id="reply-agent")
    first.input_id = input_message(s, first, "first")
    append_run(s, "completed")
    child = fork(s, first.input_id)
    assert child.extra.fork.initial_launch.agent_id == "reply-agent"


def _contents(store, session_id) -> list[str | None]:
    return [r.message.get("content") for r in store.contexts.get(session_id)]


def test_agent_copies_up_to_the_deriving_call_including_the_current_turn(fork_store):
    """当前回合到发起调用为止都进分支；发起调用补上「未继承」结果，分支的工具协议完整。"""
    s = fork_store
    earlier = append_run(s, "completed")
    run = append_run(s, "running")
    call(s, run)
    child = agent_copy(s, run)
    assert _contents(s, child.id) == [
        "固定系统指令",
        f"input-{earlier.id}",
        f"reply-{earlier.id}",
        f"input-{run.id}",
        f"reply-{run.id}",
        "",
        NOT_INHERITED_CONTENT,
    ]
    assert s.contexts.get(child.id)[-1].message["tool_call_id"] == "fork-call"
    # 三种分叉展示同一种：继承的历史照来源投影（前端在切点处默认收起），发起调用落到「已取消 · 未继承」。
    messages = snapshot(s, child)["messages"]
    assert messages and all(m["inherited"] for m in messages)
    [part] = [p for p in messages[-1]["parts"] if p["type"] == "tool-call"]
    assert part["toolCallId"] == "fork-call" and part["status"] == "cancelled"
    assert s.runs.list_by_session(child.id) == []


def test_fork_carries_the_writable_root_and_later_copies_inherit_it(fork_store):
    """可写根随上下文继承：带上下文的委派写入收窄后的值，从它再复制出的委派不收窄时原样带上；侧栏会话
    不会带可写根。"""
    s = fork_store
    append_run(s, "completed")
    run = append_run(s, "running")
    call(s, run)
    child = agent_copy(s, run, narrowed_root="pkg")
    assert child.extra.writable_root == "pkg"
    source = s.session
    s.session = child
    child_run = s.runs.create(child.id, status="running")
    call(s, child_run, "copy-again")
    grandchild = agent_copy(s, child_run, "copy-again", derivation_depth=2)
    assert grandchild.extra.writable_root == "pkg"
    s.session = source
    assert agent_copy(s, run, "fork-call").extra.writable_root is None

    # 侧栏会话恒为整个工作区：只有委派收窄，侧栏会话只从侧栏会话复制，所以读取边界拒绝带可写根的侧栏会话。
    sidebar_fork = child.extra.model_copy(update={"deriving_call_id": None})
    for session_type, extra in (
        (SessionType.USER, SessionExtra(writable_root="pkg")),
        (SessionType.USER_FORK, sidebar_fork),
    ):
        with pytest.raises(ValueError, match="writable root"):
            extra.validate_session_type(session_type)


def test_agent_copy_publishes_the_catalog_change_after_commit(fork_store, monkeypatch):
    """Agent 发起的复制在父 Run 运行中建出，只能经目录失效推送得知（委派不进侧栏，由推送那一侧过滤）。"""
    from app.service import depends

    published = []
    feed = type(
        "Feed", (), {"publish_catalog": staticmethod(lambda *args: published.append(args))}
    )()
    monkeypatch.setattr(depends, "get_session_feed", lambda: feed)
    s = fork_store
    run = append_run(s, "running")
    call(s, run)
    child = agent_copy(s, run)
    assert published == [(child.workspace_id, child.session_type)]


def test_agent_in_a_run_without_input_keeps_the_previous_reply_and_the_current_turn(fork_store):
    """没有输入的回合：上一条回复与这一回合到发起调用为止都在。"""
    s = fork_store
    previous = append_run(s, "completed")
    run = s.runs.create(s.session.id, status="running")
    append(
        s,
        run,
        {"role": "user", "content": "<background_result>"},
        metadata=UserMessageMetadata(kind="background_result", tool_call_id="bg"),
        project=False,
    )
    append(s, run, {"role": "assistant", "content": "current turn"})
    call(s, run)
    child = agent_copy(s, run)
    assert _contents(s, child.id)[-6:] == [
        f"input-{previous.id}",
        f"reply-{previous.id}",
        "<background_result>",
        "current turn",
        "",
        NOT_INHERITED_CONTENT,
    ]


def test_agent_copy_keeps_a_letter_that_arrived_before_the_call(fork_store):
    """途中来信在发起调用之前并入：分支和发起方一样读到过它。"""
    s = fork_store
    run = append_run(s, "running")
    input_message(s, run, "letter on the way", "agent_message")
    call(s, run)
    child = agent_copy(s, run)
    assert _contents(s, child.id)[-3:] == ["letter on the way", "", NOT_INHERITED_CONTENT]


def test_forks_from_one_batch_share_a_byte_identical_prefix(fork_store):
    """同一条消息里的几次派生：每个分支里这条消息的全部调用都是同一段「未继承」结果，前缀逐字节相同，
    能共用提示词缓存；各分支只在随后的身份通知上不同。"""
    s = fork_store
    run = append_run(s, "running")
    append(
        s,
        run,
        {
            "role": "assistant",
            "content": "",
            "tool_calls": [
                {"id": cid, "type": "function", "function": {"name": "delegate_task", "arguments": "{}"}}
                for cid in ("fork-a", "fork-b")
            ],
        },
    )
    a, b = agent_copy(s, run, "fork-a"), agent_copy(s, run, "fork-b")
    prefix_a = [r.message for r in s.contexts.get(a.id)]
    assert prefix_a == [r.message for r in s.contexts.get(b.id)]
    assert [m.get("tool_call_id") for m in prefix_a[-2:]] == ["fork-a", "fork-b"]
    assert {m["content"] for m in prefix_a[-2:]} == {NOT_INHERITED_CONTENT}


@pytest.mark.parametrize("depth", [1, 2])
def test_agent_copy_keeps_the_source_tools_at_any_depth(fork_store, monkeypatch, depth):
    """工具列表是请求前缀的一部分：到深度上限也不改，派生限制交给运行期准入。"""
    s = fork_store
    # 需要用户界面的工具（提议会话）与派生工具都留在副本的 schema 里，由准入拒绝。
    tools = [{"name": "read_file"}, {"name": "start_session"}, {"name": "delegate_task"}]
    with s.factory() as db:
        db.execute(
            update(SessionModel)
            .where(SessionModel.id == s.session.id)
            .values(tool_surface={"schemas": tools, "deferred": ["start_session"]})
        )
        db.commit()
    monkeypatch.setattr(Settings, "AGENT_MAX_DERIVATION_DEPTH", 2)
    run = append_run(s, "running")
    call(s, run)
    child = agent_copy(s, run, derivation_depth=depth)
    assert child.derivation_depth == depth
    assert child.tool_surface.schemas == tools
    assert child.tool_surface.deferred == ["start_session"]


def test_manual_fork_cuts_after_the_whole_reply_a_letter_arrived_in(fork_store):
    s = fork_store
    run = append_run(s, "completed")
    input_message(s, run, "letter on the way", "agent_message")
    append(s, run, {"role": "assistant", "content": "reply after letter"})
    later = append_run(s, "completed")
    child = fork(s, run.input_id)
    contents = [r.message.get("content") for r in s.contexts.get(child.id)]
    assert contents[-1] == "reply after letter" and f"input-{later.id}" not in contents


def test_agent_on_the_first_turn_forks_the_first_turn_up_to_the_call(fork_store):
    s = fork_store
    run = append_run(s, "running")
    call(s, run)
    child = agent_copy(s, run)
    rows = s.contexts.get(child.id)
    assert [r.message.get("content") for r in rows] == [
        "固定系统指令",
        f"input-{run.id}",
        f"reply-{run.id}",
        "",
        NOT_INHERITED_CONTENT,
    ]
    # 分叉继承 Agent 已看到的配置基准：系统行原样复制，指纹随之过来。
    assert rows[0].metadata == SystemMessageMetadata(
        prompt_sources={"workspace_instructions": {"AGENTS.md": _SEEN}}
    )


def test_agent_in_a_branch_inherits_the_branch_history(fork_store):
    s = fork_store
    earlier = append_run(s, "completed")
    s.session = fork(s, earlier.input_id)
    run = s.runs.create(s.session.id, status="running")
    call(s, run)
    child = agent_copy(s, run)
    assert f"reply-{earlier.id}" in [r.message.get("content") for r in s.contexts.get(child.id)]


def test_a_context_copy_cannot_be_forked_by_the_user(fork_store):
    """带上下文的委派是只读会话，不能再手动分叉成侧栏会话（身份与能力会对不上）。"""
    from app.models.session.session_fork_errors import SessionForkConflictError

    s = fork_store
    run = append_run(s, "running")
    call(s, run)
    child = agent_copy(s, run)
    s.session = child
    local = s.runs.create(child.id, status="completed")
    assignment = input_message(s, local, "child assignment", "agent_message")
    append(s, local, {"role": "assistant", "content": "child reply"})
    with pytest.raises(SessionForkConflictError) as raised:
        fork(s, assignment)
    assert raised.value.code == "FORK_SOURCE_UNSUPPORTED" and not raised.value.retryable


def test_prefix_repairs_missing_tool_result_without_later_output(fork_store):
    s = fork_store
    run = append_run(s, "running")
    call(s, run, "earlier-call")
    input_message(s, run, "excluded")
    append(
        s,
        run,
        {"role": "tool", "tool_call_id": "earlier-call", "content": "SECRET LATER RESULT"},
        metadata=ToolMessageMetadata(status="completed"),
    )
    child = fork(s, run.input_id)
    entries = s.context.entries_in_context(child.id)
    assert all(not plan.missing_slots for plan in plan_tool_call_closures(entries))
    body = str([entry.message for entry in entries])
    assert "SECRET LATER RESULT" not in body
    assert "not inherited" in body
    assert snapshot(s, child)["messages"][-1]["outcome"] is None


def test_pending_history_is_inert_and_source_deletion_does_not_remove_it(fork_store):
    s = fork_store
    run = append_run(s, "running")
    call(s, run, "pending")
    append(
        s,
        run,
        {"role": "tool", "tool_call_id": "pending", "content": "Awaiting user"},
        metadata=ToolMessageMetadata(status="pending"),
    )
    input_message(s, run, "later")
    child = fork(s, run.input_id)
    assert s.context_service.awaiting_decision_calls(child.id) == {}
    assert s.contexts.list_unsettled_placeholders(child.id) == []
    part = snapshot(s, child)["messages"][-1]["parts"][-1]
    assert part["status"] == "cancelled" and part["awaitingUser"] is False
    # 占位行的正文原样复制（来源已把它发给过模型）；结论不会来了由身份声明点名。
    assert s.contexts.get(child.id)[-1].message["content"] == "Awaiting user"
    assert "delegate_task (pending)" in _identity_notice(child)
    with s.factory.begin() as db:
        s.contexts.delete_by_session_ids([s.session.id], db)
        s.runs.delete_by_ids([run.id], db)
        s.sessions.delete_by_ids([s.session.id], db)
    assert len(s.contexts.get(child.id)) == 5
    snapshot(s, child)


def background_placeholder(s, run, call_id, status):
    call(s, run, call_id)
    work = BackgroundWork(run_id=run.id, label="work", started_at="2026-01-01T00:00:00Z")
    append(
        s,
        run,
        {"role": "tool", "tool_call_id": call_id, "content": '{"status":"submitted"}'},
        metadata=ToolMessageMetadata(status=status, background=work),
    )


def test_call_answered_after_the_cut_keeps_its_card_and_is_named_to_the_model(fork_store):
    """结论写在切点后面时，占位正文只剩「已提交」，模型会以为工作还在进行。

    历史行不改写（分支的请求要以来源已发出的内容为前缀），所以由身份声明点名这次调用的结论不会来了；
    卡片照来源原样。
    """
    s = fork_store
    run = append_run(s, "running")
    background_placeholder(s, run, "bg", "completed")
    input_message(s, run, "next turn")
    append(
        s,
        run,
        {"role": "user", "content": "<background_result>real conclusion"},
        metadata=UserMessageMetadata(kind="background_result", tool_call_id="bg"),
        project=False,
    )
    child = fork(s, run.input_id)
    body = str([r.message for r in s.contexts.get(child.id)])
    assert "real conclusion" not in body
    notice = _identity_notice(child)
    assert "delegate_task (bg)" in notice and "will never arrive here" in notice
    # 卡片照来源原样：来源已把占位结算成终态，后台记录与展示都是真的；只是模型没读到结论。
    part = snapshot(s, child)["messages"][-1]["parts"][-1]
    assert part["status"] == "completed" and part["background"]["label"] == "work"


def test_call_answered_before_the_cut_keeps_its_placeholder_and_conclusion(fork_store):
    s = fork_store
    run = append_run(s, "running")
    background_placeholder(s, run, "bg", "completed")
    append(
        s,
        run,
        {"role": "user", "content": "<background_result>real conclusion"},
        metadata=UserMessageMetadata(kind="background_result", tool_call_id="bg"),
        project=False,
    )
    input_message(s, run, "next turn")
    child = fork(s, run.input_id)
    body = str([r.message for r in s.contexts.get(child.id)])
    assert "submitted" in body and "real conclusion" in body
    assert "will never arrive here" not in _identity_notice(child)


def test_copied_rows_are_byte_identical_to_what_the_source_already_sent(fork_store):
    """分支发给模型的内容以来源已发出的内容为前缀：复制范围内的每一行正文与来源逐字节相同。

    来源此前的请求里就是这些内容（提示词缓存按前缀命中；Claude 的思考块绑定在它之前的全部内容上，
    改一个字节后面的思考块就失效）。占位结论没继承过来也不例外——那由身份声明说明，不改历史。
    """
    s = fork_store
    run = append_run(s, "running")
    call(s, run, "waiting")
    append(
        s,
        run,
        {"role": "tool", "tool_call_id": "waiting", "content": "Awaiting user"},
        metadata=ToolMessageMetadata(status="pending"),
    )
    background_placeholder(s, run, "bg", "completed")
    input_message(s, run, "next turn")
    append(
        s,
        run,
        {"role": "user", "content": "<background_result>real conclusion"},
        metadata=UserMessageMetadata(kind="background_result", tool_call_id="bg"),
        project=False,
    )

    child = fork(s, run.input_id)

    source_rows = [r for r in s.contexts.get(s.session.id) if r.include_in_context]
    copied = [r for r in s.contexts.get(child.id) if r.include_in_context]
    assert copied, "分支应有复制来的历史"
    assert [json.dumps(r.message, sort_keys=True) for r in copied] == [
        json.dumps(r.message, sort_keys=True) for r in source_rows[: len(copied)]
    ]


def test_truncated_run_has_no_later_outcome(fork_store):
    s = fork_store
    run = append_run(s, "failed")
    input_message(s, run, "later failure")
    append(s, run, {"role": "assistant", "content": "later answer"})
    child = fork(s, run.input_id)
    assert all(m["outcome"] is None for m in snapshot(s, child)["messages"])


def test_orphan_protocol_aborts_whole_copy(fork_store):
    s = fork_store
    run = append_run(s, "completed")
    append(
        s,
        run,
        {"role": "tool", "tool_call_id": "orphan", "content": "bad"},
        metadata=ToolMessageMetadata(status="completed"),
    )
    input_message(s, run, "cut")
    with pytest.raises(ContextProtocolError):
        fork(s, run.input_id)
    assert len(s.service.list_sessions_for_workspace(s.workspace.id)) == 1


@pytest.mark.parametrize(
    "payload",
    [
        {"beforeMessageId": "123"},
        {"replyMessageId": "123"},
        {"replyMessageId": "assistant-0"},
        {"replyMessageId": "assistant-12"},
        {"replyMessageId": "assistant-run-3"},
        {"replyMessageId": "assistant-turn-0"},
        {"replyMessageId": "assistant-run-x"},
        {"replyMessageId": "assistant-context"},
        {"runId": 1},
    ],
)
def test_api_accepts_only_a_reply_id(payload):
    with pytest.raises(ValidationError):
        ForkSessionRequest.model_validate(payload)


def test_api_decodes_the_reply_into_its_turn():
    assert ForkSessionRequest(replyMessageId="assistant-turn-5").turn == 5


def test_unknown_reply_returns_404(fork_store):
    with pytest.raises(HTTPException) as caught:
        fork_api(fork_store, "assistant-turn-999")
    assert caught.value.status_code == 404


def test_workspace_busy_is_a_retryable_conflict(fork_store, monkeypatch):
    store = fork_store
    run = append_run(store, "completed")

    @contextmanager
    def busy(workspace_id, timeout):
        assert workspace_id == store.workspace.id
        assert timeout == 10
        raise TimeoutError("workspace busy")
        yield  # pragma: no cover

    monkeypatch.setattr(workspace_operations, "operation", busy)
    with pytest.raises(SessionForkConflictError) as caught:
        fork_api(store, reply_of(store, run.input_id))
    assert caught.value.kind is RejectionKind.CONFLICT
    assert caught.value.code == "WORKSPACE_BUSY"
    assert caught.value.retryable is True


def test_success_response_does_not_read_database_after_commit(fork_store, monkeypatch):
    store = fork_store
    run = append_run(store, "completed")

    def forbidden(*args):
        raise AssertionError("post-commit read")

    monkeypatch.setattr(store.service, "get_session", forbidden)
    response = fork_api(store, reply_of(store, run.input_id))
    assert response.session_id != store.session.id
    assert "fork_available" not in response.model_dump()


def test_request_cancellation_does_not_release_workspace_before_worker_finishes(
    fork_store, monkeypatch
):
    store = fork_store
    run = append_run(store, "completed")
    entered, release, finished = threading.Event(), threading.Event(), threading.Event()
    original_copy = ForkSource.copy_before
    original_worker = store.service._fork_at_turn

    def slow_copy(*args, **kwargs):
        entered.set()
        assert release.wait(3)
        return original_copy(*args, **kwargs)

    def worker(*args):
        try:
            return original_worker(*args)
        finally:
            finished.set()

    monkeypatch.setattr(ForkSource, "copy_before", slow_copy)
    monkeypatch.setattr(store.service, "_fork_at_turn", worker)

    async def scenario():
        request = asyncio.create_task(fork_call(store, run.input_id))
        try:
            assert await asyncio.to_thread(entered.wait, 3)
            request.cancel()
            with pytest.raises(asyncio.CancelledError):
                await request
            with (
                pytest.raises(TimeoutError),
                workspace_operations.operation(store.workspace.id, timeout=0),
            ):
                pass
        finally:
            release.set()
            assert await asyncio.to_thread(finished.wait, 3)
        with workspace_operations.operation(store.workspace.id, timeout=0):
            assert len(store.service.list_sessions_for_workspace(store.workspace.id)) == 2

    asyncio.run(scenario())


def test_runtime_controls_ignore_inherited_tool_and_scopes_pair_reused_ids(fork_store):
    from app.core.context.runtime_message_context_manager import RuntimeMessageContextManager

    s = fork_store
    old = append_run(s, "completed")
    call(s, old, "reused")
    append(
        s,
        old,
        {"role": "tool", "tool_call_id": "reused", "content": "old result"},
        metadata=ToolMessageMetadata(status="completed"),
    )
    child = fork(s, old.input_id)
    manager = RuntimeMessageContextManager.__new__(RuntimeMessageContextManager)
    manager._used_call_ids = set()
    manager._response_call_ids = {}
    manager._entries = s.context.entries_in_context(child.id)
    assert manager._find_tool_call("reused") is None
    assert manager.tool_result_metadata("reused") is None
    with pytest.raises(KeyError):
        manager.update_tool_result_metadata("reused", ToolMessageMetadata(status="completed"))
    s.session = child
    local = s.runs.create(child.id, status="completed")
    input_message(s, local, "local session")
    call(s, local, "reused")
    append(
        s,
        local,
        {"role": "tool", "tool_call_id": "reused", "content": "local result"},
        metadata=ToolMessageMetadata(status="completed"),
    )
    entries = s.context.entries_in_context(child.id)
    plans = plan_tool_call_closures(entries)
    assert len(plans) == 2
    assert all(not p.missing_slots for p in plans)
    assert entries[plans[0].slots[0].tool_index].message["content"] == "old result"
    assert entries[plans[1].slots[0].tool_index].message["content"] == "local result"


def test_interrupted_output_survives_a_context_copy(fork_store):
    s = fork_store
    earlier = append_run(s, "cancelled")
    append(s, earlier, {"role": "assistant", "content": "PARTIAL_OUTPUT"}, include=False)
    current = append_run(s, "running")
    call(s, current)
    child = agent_copy(s, current)
    copied = s.contexts.get(child.id, include_in_context=False)
    partial = next(r for r in copied if r.message.get("content") == "PARTIAL_OUTPUT")
    assert partial.retained and not partial.include_in_context and partial.project_to_transport
    assert "PARTIAL_OUTPUT" not in str([r.message for r in s.contexts.get(child.id)])


def _expired_question(s, run, call_id="ask"):
    """提问被停止后原地作废：占位推到「已取消」、正文仍是「等待决定」，结局只在那条作废通知里。"""
    call(s, run, call_id)
    append(
        s,
        run,
        {
            "role": "tool",
            "tool_call_id": call_id,
            "content": "This tool call is awaiting the user's decision.",
        },
        metadata=ToolMessageMetadata(status="cancelled", cancel_reason="未作答"),
    )


def _expired_notice(call_id="ask"):
    from app.core.workflow.message_queue.message_bodies.notice import NoticeBody

    return NoticeBody(
        content="Your question was not answered",
        notice_kind="decision_expired",
        tool_call_ids=[call_id],
    )


def test_question_expired_in_place_with_its_notice_still_queued_is_not_inherited(fork_store):
    """实测复现：ask_user 等回答时用户停止 → 分叉最后一条回复。作废通知还在来源队列里没并入，分支收不到；
    原样继承的话分支模型读到「等待决定」，会说「我在等你回答」，而卡片已是已取消、用户没法回答。"""
    from app.core.workflow.message_queue.session_message import SessionMessage
    from app.service import depends

    s = fork_store
    run = append_run(s, "cancelled")
    _expired_question(s, run)
    depends.get_session_message_queue().put(s.session.id, SessionMessage.of(_expired_notice()))

    child = fork(s, run.input_id)

    # 占位正文原样复制（不改写已发给过模型的历史）；提问已作废由身份声明点名，模型不会再等回答。
    notice = _identity_notice(child)
    assert "(ask)" in notice and "Do not wait for them" in notice


def test_question_expired_in_place_with_its_notice_after_the_cut_is_not_inherited(fork_store):
    from app.models.message_context.message_metadata.user_message_metadata import NoticeEntry

    s = fork_store
    run = append_run(s, "cancelled")
    _expired_question(s, run)
    later = s.runs.create(s.session.id, status="completed")
    notice = _expired_notice()
    append(
        s,
        later,
        {"role": "user", "content": f"<system_notice>{notice.content}</system_notice>"},
        metadata=UserMessageMetadata(
            kind="notice",
            notices=[
                NoticeEntry(
                    notice_kind=notice.notice_kind, content=notice.content, tool_call_ids=["ask"]
                )
            ],
        ),
        project=False,
    )
    input_message(s, later, "next")

    child = fork(s, run.input_id)

    # 占位正文原样复制（不改写已发给过模型的历史）；提问已作废由身份声明点名，模型不会再等回答。
    notice = _identity_notice(child)
    assert "(ask)" in notice and "Do not wait for them" in notice


def test_manual_fork_of_a_conversation_with_a_handover_restates_identity(fork_store):
    """交接通知说的是来源自己的身份（提议开出的分叉：「你是 B，从 A 的提议开出」），手动分叉复制到它时，
    分支的身份通知要声明它不再适用。"""
    from app.models.message_context.message_metadata.user_message_metadata import NoticeEntry
    from app.service import depends

    s = fork_store
    run = append_run(s, "completed")
    # 来源是一个历史里带交接通知的侧栏分叉（下面直接写入那条通知行）。
    child = fork(s, run.input_id)
    s.session = child
    local = s.runs.create(child.id, status="completed")
    append(
        s,
        local,
        {"role": "user", "content": "<system_notice>You are session B</system_notice>"},
        metadata=UserMessageMetadata(
            kind="notice",
            notices=[NoticeEntry(notice_kind="fork_handover", content="You are session B")],
        ),
        project=False,
    )
    assignment = input_message(s, local, "child assignment", "agent_message")
    append(s, local, {"role": "assistant", "content": "child reply"})

    manual = fork(s, assignment)

    [message] = depends.get_session_message_queue().pending_nowait(manual.id)
    assert message.body.notice_kind == "fork_handover"
    assert f"You are session {manual.id}" in message.body.content
    s.session = manual
    plain = s.runs.create(manual.id, status="completed")
    again = input_message(s, plain, "plain")
    append(s, plain, {"role": "assistant", "content": "plain reply"})
    # 分支自己的历史里同样有那条交接通知（继承来的），再手动分叉照样补（手动分叉现在每次都补）。
    assert depends.get_session_message_queue().pending_nowait(fork(s, again).id)


def test_plain_manual_fork_is_told_its_own_id_and_scratch_dir(fork_store):
    """分叉原样沿用来源的系统提示词，里面的临时目录是来源的、写不进去：手动分叉每次都发身份更正，写明自己的
    会话 id 与临时目录；没复制到交接通知时措辞也成立。"""
    from app.common.path.system_cosir import session_scratch_dir
    from app.service import depends

    s = fork_store
    run = append_run(s, "completed")

    child = fork(s, run.input_id)

    [message] = depends.get_session_message_queue().pending_nowait(child.id)
    assert message.body.notice_kind == "fork_handover"
    assert (
        f"You are session {child.id}, a copy the user made of session {s.session.id}"
        in message.body.content
    )
    assert f"Your scratch directory is {session_scratch_dir(child.id)};" in message.body.content
    assert str(session_scratch_dir(s.session.id)) + ";" not in message.body.content


def test_agent_copy_is_written_with_its_handover_in_the_same_transaction(fork_store):
    """带上下文的委派的身份声明归分叉层：副本一建好，队列里就有交接通知（身份、派生方、自己的临时目录），排在
    任务说明之前；收窄了可写根时附上范围。与副本同一事务写入，不会留下不知道自己是谁的副本。"""
    from app.common.path.system_cosir import session_scratch_dir
    from app.service import depends

    s = fork_store
    run = append_run(s, "running")
    call(s, run)

    child = agent_copy(s, run)

    [message] = depends.get_session_message_queue().pending_nowait(child.id)
    assert message.body.notice_kind == "fork_handover"
    assert (
        f"You are session {child.id}, a background child that session {s.session.id} delegated"
        in message.body.content
    )
    # 复制来的系统提示词面向用户：交接通知更正为没人在这里对话、需要用户的工具会被拒绝。
    assert "the user can open this conversation to read it but cannot reply" in message.body.content
    assert "writable root" not in message.body.content
    assert f"Your scratch directory is {session_scratch_dir(child.id)};" in message.body.content

    call(s, run, "fork-narrowed")
    narrowed = agent_copy(s, run, "fork-narrowed", title="Narrow", narrowed_root="pkg/web")
    [message] = depends.get_session_message_queue().pending_nowait(narrowed.id)
    assert "Your writable root is pkg/web" in message.body.content


# ---- 入口规则：切点之前交出去的工作必须都已了结（三种分叉同一条） ----


def _delegated_child(s, run, call_id, title="Scout"):
    """来源在 ``run`` 里委派出的子会话：委派调用当场完成，结果行带子会话 id（看板与卡片按它认）。"""
    from app.models.session.session_extra import SessionExtra as Extra

    call(s, run, call_id)
    child = s.sessions.create(
        s.session.workspace_id,
        title,
        session_type=SessionType.DELEGATED,
        deriver_session_id=s.session.id,
        extra=Extra(deriving_call_id=call_id),
    )
    append(
        s,
        run,
        {"role": "tool", "tool_call_id": call_id, "content": '{"status":"started"}'},
        metadata=ToolMessageMetadata(
            status="completed",
            display_data={"kind": "delegation-result", "child_session_id": child.id, "title": title},
        ),
    )
    return child


def _report(s, run, child, status="completed", *, ending="final"):
    from app.models.message_context.conversation_input import AgentReport

    source = MessageSource(
        session_id=child.id, name=child.title, report=AgentReport(status=status, ending=ending)
    )
    append(
        s,
        run,
        {"role": "user", "content": f"report from {child.title}"},
        metadata=UserMessageMetadata(
            kind="agent_message", presentation=UserInputPresentation(text="report"), source=source
        ),
        message_id=s.context.max_sequence(s.session.id) + 500,
    )


def _open(monkeypatch, *session_ids):
    monkeypatch.setattr(
        "app.core.orchestration.outstanding_work.OutstandingWork.session_open",
        lambda session_id: session_id in session_ids,
    )


def test_a_running_background_command_before_the_cut_blocks_the_fork(fork_store):
    """切点之前还在跑的后台命令（占位仍是 pending）挡住分叉；它之前的回合照常能分叉。"""
    s = fork_store
    first = append_run(s, "completed")
    run = append_run(s, "completed")
    background_placeholder(s, run, "bg", "pending")
    with pytest.raises(SessionForkConflictError) as caught:
        fork_api(s, reply_of(s, run.input_id))
    assert caught.value.kind is RejectionKind.CONFLICT
    assert caught.value.code == "FORK_TURN_UNSETTLED"
    assert "work" in caught.value.message
    assert fork(s, first.input_id).session_type == SessionType.USER_FORK


def test_an_open_child_before_the_cut_blocks_every_kind_of_fork(fork_store, monkeypatch):
    """没了结的子会话（口径只在 OutstandingWork）同样挡住手动分叉与带上下文的委派，消息里点名它。"""
    from app.models.session.session_fork_errors import SessionForkConflictError

    s = fork_store
    run = append_run(s, "running")
    child = _delegated_child(s, run, "dlg")
    _open(monkeypatch, child.id)
    input_message(s, run, "next")
    with pytest.raises(SessionForkConflictError) as caught:
        fork_api(s, reply_of(s, run.input_id))
    assert caught.value.code == "FORK_TURN_UNSETTLED"
    assert "Scout" in caught.value.message
    call(s, run, "copy")
    with pytest.raises(SessionForkConflictError) as agent:
        agent_copy(s, run, "copy")
    assert agent.value.code == "FORK_TURN_UNSETTLED" and "wait_messages" in agent.value.message

    _open(monkeypatch)
    assert agent_copy(s, run, "copy").session_type == SessionType.DELEGATED


def test_a_call_in_the_copying_message_does_not_block_its_own_fork(fork_store, monkeypatch):
    """同一条消息里先委派、再带上下文委派：前一个子会话还没了结，但它的结果行还没写（同批调用是分叉这个动作本身），
    不挡住这次复制。"""
    from app.models.session.session_extra import SessionExtra as Extra

    s = fork_store
    run = append_run(s, "running")
    append(
        s,
        run,
        {
            "role": "assistant",
            "content": "",
            "tool_calls": [
                {"id": cid, "type": "function", "function": {"name": "delegate_task", "arguments": "{}"}}
                for cid in ("fresh", "copy")
            ],
        },
    )
    sibling = s.sessions.create(
        s.session.workspace_id,
        "Sibling",
        session_type=SessionType.DELEGATED,
        deriver_session_id=s.session.id,
        extra=Extra(deriving_call_id="fresh"),
    )
    _open(monkeypatch, sibling.id)
    assert agent_copy(s, run, "copy").session_type == SessionType.DELEGATED


def test_an_awaiting_question_keeps_its_card_data_but_settles_as_not_inherited(fork_store):
    """等用户回答的提问不挡分叉：分支里卡片落到「已取消 · 未继承」，展示数据照留。"""
    s = fork_store
    run = append_run(s, "running")
    call(s, run, "ask")
    append(
        s,
        run,
        {"role": "tool", "tool_call_id": "ask", "content": "Awaiting user"},
        metadata=ToolMessageMetadata(status="pending", display_data={"kind": "question", "question": "Q?"}),
    )
    input_message(s, run, "later")
    child = fork(s, run.input_id)
    copied = s.contexts.get(child.id)[-1]
    assert copied.metadata.status == "cancelled" and copied.metadata.cancel_reason == "此分叉未继承调用结果"
    assert copied.metadata.display_data == {"kind": "question", "question": "Q?"}


def test_the_notice_names_children_whose_final_report_stayed_in_the_source(fork_store):
    """汇报在切点之后的子会话属于来源：身份声明点名它、让模型用 session_read；汇报已复制过来的不点名；
    每种分叉都提醒工作区与来源共用。"""
    s = fork_store
    run = append_run(s, "completed")
    reported = _delegated_child(s, run, "dlg-a", "Reported")
    _report(s, run, reported)
    late = _delegated_child(s, run, "dlg-b", "Late")
    _report(s, run, late, ending="interim")
    later = append_run(s, "completed")
    _report(s, later, late)
    notice = _identity_notice(fork(s, run.input_id))
    assert f"Late (session {late.id})" in notice and "session_read" in notice
    assert "Reported (session" not in notice
    assert "This workspace is shared with session" in notice
    assert "a copy the user made" in notice and "up to the reply the user chose" in notice


def test_a_fork_board_carries_the_inherited_work_frozen(fork_store):
    """分叉的看板带继承来的工作：命令取复制来的占位，子 Agent 的结局取继承历史里它最后一份最终汇报，都不能停。"""
    s = fork_store
    run = append_run(s, "completed")
    background_placeholder(s, run, "bg", "completed")
    failed = _delegated_child(s, run, "dlg-a", "Failed")
    _report(s, run, failed, "failed")
    quiet = _delegated_child(s, run, "dlg-b", "Quiet")
    child = fork(s, run.input_id)
    from app.assistant_transport.state.conversation_state_background import (
        project_background_tasks,
        validate_background_tasks,
    )

    entries = project_background_tasks(snapshot(s, child)["messages"], {}, {}, frozenset())
    validate_background_tasks(entries)
    board = {e["toolCallId"]: e for e in entries}
    assert board["bg"]["inherited"] is True and board["bg"]["status"] == "completed"
    assert board["dlg-a"]["status"] == "failed" and board["dlg-a"]["sessionId"] == failed.id
    assert board["dlg-b"]["status"] == "completed" and board["dlg-b"]["sessionId"] == quiet.id
    assert all(e["turn"] == turn_of_input(s, run.input_id) for e in board.values())
    assert all(e["outstanding"] in (None, False) for e in board.values())


def test_no_inherited_call_is_left_unfinished(fork_store):
    """分支里没有「未结束」的继承调用：被打断的草稿里的调用、发起复制那条消息里的调用都落到终态，前端不需要
    「继承时未结束」这种兜底。"""
    s = fork_store
    run = append_run(s, "cancelled")
    append(
        s,
        run,
        {
            "role": "assistant",
            "content": "partial",
            "tool_calls": [
                {"id": "draft", "type": "function", "function": {"name": "execute_terminal", "arguments": "{}"}}
            ],
        },
        include=False,
    )
    current = append_run(s, "running")
    call(s, current)
    for child in (fork(s, run.input_id), agent_copy(s, current)):
        parts = [
            p for m in snapshot(s, child)["messages"] for p in m["parts"] if p["type"] == "tool-call"
        ]
        assert parts and all(p["status"] not in ("pending", "running") for p in parts), parts
