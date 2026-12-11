import json
from types import SimpleNamespace

import pytest
from openai.types.chat import (
    ChatCompletionAssistantMessageParam,
)

from app.core.context.context_entry import ContextEntry
from app.core.context.runtime_message_context_manager import RuntimeMessageContextManager
from app.core.llm_provider.base.model_usage import ModelUsage
from app.models.deliverable_file import DeliveredUrl
from app.models.message_context.message_metadata.assistant_message_metadata import (
    AssistantMessageMetadata,
)
from app.models.message_context.message_metadata.base.message_metadata_base import (
    EmptyMessageMetadata,
)
from app.models.message_context.message_metadata.system_message_metadata import (
    SystemMessageMetadata,
)
from app.models.message_context.message_metadata.tool_message_metadata import (
    BackgroundWork,
    ToolMessageMetadata,
    ToolResultFacts,
)
from app.models.message_context.message_metadata.user_message_metadata import (
    UserInputPresentation,
    UserMessageMetadata,
)
from tests.model_fixtures import model_response


def _user_meta(text: str) -> UserMessageMetadata:
    """落库的用户消息都带来源 ``kind``；用户输入还带展示绑定（snapshot 重建与 fork 只从这里取）。"""
    return UserMessageMetadata(kind="user_input", presentation=UserInputPresentation(text=text))


class _ContextStore:
    def __init__(self, max_sequence: int) -> None:
        self.current_max_sequence = max_sequence
        self.appended: list[tuple[int, int | None, object, int, bool]] = []
        self.loaded: list[ContextEntry] = []

    def entries_in_context(self, session_id: int) -> list[ContextEntry]:
        return list(self.loaded)

    def tool_call_ids(self, session_id: int) -> set[str]:
        return set()

    def max_sequence(self, session_id: int) -> int:
        return self.current_max_sequence

    def max_turn(self, session_id: int) -> int:
        return 0

    def run_records(self, _session_id: int, _run_id: int) -> list:
        return []

    def append(
        self,
        session_id: int,
        run_id: int | None,
        message: object,
        seq: int,
        include_in_context: bool,
        metadata: object = None,
        project_to_transport: bool = True,
        db: object = None,
        *,
        turn: int,
        message_id: int | None = None,
    ) -> ContextEntry:
        self.appended.append((session_id, run_id, message, seq, include_in_context))
        self.current_max_sequence = seq
        return ContextEntry(
            message,
            run_id,
            seq,
            metadata=metadata if metadata is not None else EmptyMessageMetadata(),
            turn=turn,
        )

    def replace_message(self, record: object, **_kwargs: object) -> None:
        self.appended.append((7, 2, record, getattr(record, "sequence", 0), False))


def _manager(
    context_store: _ContextStore, *, next_sequence: int = 0
) -> RuntimeMessageContextManager:
    manager = object.__new__(RuntimeMessageContextManager)
    manager._max_turn = 0
    manager._run_turn = None
    manager._run_shown = False
    manager._used_call_ids = set()
    manager._response_call_ids = {}
    manager._response_call_offsets = []
    manager.current_session_id = 7
    manager.workspace_id = 7
    manager.context_store = context_store
    manager.current_run_id = None
    manager.system_entry = ContextEntry(
        {"role": "system", "content": "system"},
        None,
        -1,
        metadata=SystemMessageMetadata(prompt_sources={}),
        turn=1,
    )
    manager._entries = []
    manager._message_sequence = next_sequence
    manager._draft_response = None
    return manager


def _ai_message(*call_ids: str) -> ChatCompletionAssistantMessageParam:
    """构造带工具调用的 AI 消息：配对规则以「最后一条携带 ``tool_calls`` 的 AI 消息」为目标。"""

    return {
        "role": "assistant",
        "content": "",
        "tool_calls": [
            {
                "id": call_id,
                "type": "function",
                "function": {"name": "read_file", "arguments": json.dumps({})},
            }
            for call_id in call_ids
        ],
    }


def test_background_completion_updates_work_and_preserves_existing_card():
    """完成时间必须写回真实 context manager，不能在合并 metadata 时被旧的 pending 记录覆盖。"""
    store = _ContextStore(max_sequence=2)
    manager = _manager(store)
    work = BackgroundWork(
        run_id=1,
        label="research",
        started_at="2026-01-01T00:00:00+00:00",
    )
    card = {"kind": "child-agent", "child_session_id": 11}
    manager._entries = [
        ContextEntry(
            {"role": "tool", "tool_call_id": "c", "content": "placeholder"},
            2,
            2,
            metadata=ToolMessageMetadata(status="pending", background=work, display_data=card),
            turn=1,
        )
    ]
    ended = work.model_copy(update={"ended_at": "2026-01-01T00:01:00+00:00"})
    written = manager.update_tool_result_metadata(
        "c", ToolMessageMetadata(status="completed", background=ended)
    )
    assert written.background == ended and written.display_data == card
    assert store.appended[0][2].metadata.background == ended
    assert manager.tool_result_metadata("c").background == ended


def test_merging_tool_result_metadata_keeps_the_deliverables_record():
    """逐字段构造 metadata 的合并处必须带上交付记录：后来的更新没带它时保留已有的，带了就用新的。"""
    store = _ContextStore(max_sequence=2)
    manager = _manager(store)
    record = (DeliveredUrl(url="http://localhost:5173", caption=None),)
    manager._entries = [
        ContextEntry(
            {"role": "tool", "tool_call_id": "c", "content": "presented"},
            2,
            2,
            metadata=ToolMessageMetadata(
                status="completed", facts=ToolResultFacts(deliverables=record)
            ),
            turn=1,
        )
    ]
    written = manager.update_tool_result_metadata("c", ToolMessageMetadata(status="completed"))
    assert written.facts.deliverables == record
    assert store.appended[0][2].metadata.facts.deliverables == record


def test_runtime_message_context_manager_owns_next_sequence_after_run_restart() -> None:
    """序号游标由 manager 独占：begin_run 从持久化最大序号推进一步，之后只由写入自增。"""

    context_store = _ContextStore(max_sequence=1)
    manager = _manager(context_store, next_sequence=0)
    manager.begin_run(SimpleNamespace(session_id=7, id=2))
    manager.add_message(
        {"role": "user", "content": "second message"}, metadata=_user_meta("second message")
    )

    assert context_store.appended[0][3] == 2
    assert manager._message_sequence == 3


def test_begin_run_rebuilds_memory_entries_from_persisted_context() -> None:
    """begin_run 无条件从库重建内存列表与序号：上一个 Run 留下的过时内存不会被沿用。"""
    context_store = _ContextStore(max_sequence=4)
    context_store.loaded = [
        ContextEntry({"role": "user", "content": "existing"}, 2, 3, turn=1),
    ]
    manager = _manager(context_store, next_sequence=1)
    manager._entries = [ContextEntry({"role": "user", "content": "stale"}, 1, 1, turn=1)]
    manager.begin_run(SimpleNamespace(session_id=7, id=2))

    assert manager.current_run_id == 2
    assert manager._entries == context_store.loaded
    assert manager._message_sequence == 5


def test_load_message_moves_existing_tool_result_before_later_human_message() -> None:
    """取消后追加新输入时，已有 ToolMessage 也必须紧跟原 tool call。"""

    context_store = _ContextStore(max_sequence=4)
    context_store.loaded = [
        ContextEntry(
            {
                "role": "assistant",
                "content": "",
                "tool_calls": [
                    {
                        "id": "call-1",
                        "type": "function",
                        "function": {"name": "execute_terminal", "arguments": json.dumps({})},
                    }
                ],
            },
            1,
            1,
            turn=1,
        ),
        ContextEntry({"role": "user", "content": "continue"}, 2, 2, turn=1),
        ContextEntry(
            {"role": "tool", "content": "cancelled", "tool_call_id": "call-1"}, 1, 3, turn=1
        ),
    ]
    manager = _manager(context_store)
    manager._entries = list(context_store.loaded)

    messages = manager.load_message()

    assert [message["role"] for message in messages] == [
        "system",
        "assistant",
        "tool",
        "user",
    ]
    assert messages[2].get("tool_call_id") == "call-1"
    assert messages[3].get("content") == "continue"
    assert context_store.appended == []


@pytest.mark.parametrize("include_in_context", [False, True])
def test_save_model_response_writes_once_and_controls_context_membership(include_in_context):
    """首个响应占用一个序号；只有准入响应进入 working copy。"""
    context_store = _ContextStore(max_sequence=4)
    manager = _manager(context_store, next_sequence=5)
    manager.current_run_id = 2
    response = model_response(content="最后收到的内容")
    manager.save_model_response(response, context_window=128_000, include_in_context=include_in_context)
    assert len(context_store.appended) == 1
    assert context_store.appended[0][2]["content"] == "最后收到的内容"
    assert context_store.appended[0][4] is include_in_context
    assert manager._message_sequence == 6
    assert len(manager._entries) == int(include_in_context)


def test_stream_snapshots_replace_one_identity_until_context_admission():
    context_store = _ContextStore(max_sequence=4)
    manager = _manager(context_store, next_sequence=5)
    entry = manager.save_model_response(
        model_response(content="part"),
        context_window=128_000, include_in_context=False,
    )
    identity = entry.message_id
    entry = manager.save_model_response(
        model_response(content="part tail"),
        context_window=128_000, include_in_context=False,
    )
    assert manager._message_sequence == 6
    assert manager._entries == []
    record = context_store.appended[-1][2]
    assert record.message_id == identity
    assert record.sequence == 5
    assert record.message["content"] == "part tail"
    assert not record.include_in_context
    manager.save_model_response(
        model_response(content="part tail"),
        context_window=128_000, include_in_context=True,
    )
    assert context_store.appended[-1][2].include_in_context
    assert manager._entries == [entry]
    assert manager._message_sequence == 6
    # 提交即结束本次草稿：下一次调用必须新起一行。
    assert manager._draft_response is None


def test_model_response_keeps_unknown_calls_for_the_gate():
    context_store = _ContextStore(max_sequence=0)
    manager = _manager(context_store, next_sequence=1)
    manager.current_run_id = 2
    response = model_response(
        tool_calls=[
            {
                "id": "known",
                "type": "function",
                "function": {"name": "read_file", "arguments": "{"},
            },
            {"id": "unknown", "type": "function", "function": {"name": "other", "arguments": "{}"}},
        ]
    )

    entry = manager.save_model_response(response, context_window=128_000, include_in_context=True)

    # 不认识的工具名不在这里过滤：随响应进上下文，由准入门禁给出错误观察。
    assert [call["id"] for call in entry.message["tool_calls"]] == ["known", "unknown"]
    assert entry.message["tool_calls"][0]["function"]["arguments"] == "{"


def test_model_response_metadata_keeps_normalized_stop_vendor_reason_and_usage():
    """响应行的观测信息：归一后的结束原因供分支与展示，厂商原值只供排查，用量是归一后的形状。"""
    manager = _manager(_ContextStore(max_sequence=0), next_sequence=1)
    manager.current_run_id = 2

    entry = manager.save_model_response(
        model_response(
            "答到一半",
            finish_reason="length",
            usage={
                "prompt_tokens": 100,
                "completion_tokens": 5,
                "prompt_tokens_details": {"cached_tokens": 40, "cache_write_tokens": 25},
            },
        ),
        context_window=128_000, include_in_context=True,
    )

    assert entry.metadata == AssistantMessageMetadata(
        completion_id="completion-test",
        model="test",
        stop="truncated",
        finish_reason="length",
        usage=ModelUsage(
            input_tokens=100,
            output_tokens=5,
            total_tokens=105,
            cache_hit_tokens=40,
            cache_write_tokens=25,
            cache_miss_tokens=60,
        ),
        context_window=128_000,
    )


def test_colliding_call_ids_are_frozen_in_place_on_the_response_message():
    """调用 id 就地冻结在 ``response.message`` 上：调用方读返回行（同一个消息对象）拿到规范 id。

    身份按调用在响应里的位置冻结：后续帧里厂商把 id 拼长了，也沿用首次出现时定下的 id。
    """
    manager = _manager(_ContextStore(max_sequence=0), next_sequence=1)
    manager.current_run_id = 2
    manager._used_call_ids = {"call_0"}

    def call(call_id: str, arguments: str) -> dict:
        return {
            "id": call_id,
            "type": "function",
            "function": {"name": "read_file", "arguments": arguments},
        }

    first = model_response(tool_calls=[call("call_0", "{"), call("fresh", "{}")], finish_reason=None)
    entry = manager.save_model_response(first, context_window=128_000, include_in_context=False)
    assert entry.message is first.message
    assert [c["id"] for c in first.message["tool_calls"]] == ["call_0_2", "fresh"]

    later = model_response(
        tool_calls=[call("call_0call_0", "{}"), call("fresh", "{}")], finish_reason="tool_calls"
    )
    entry = manager.save_model_response(later, context_window=128_000, include_in_context=True)
    assert entry.message is later.message
    assert [c["id"] for c in entry.message["tool_calls"]] == ["call_0_2", "fresh"]
    assert entry.message["tool_calls"][0]["function"]["arguments"] == "{}"
    # 提交后这次响应的位置记账清空：下一次响应里的同名 id 是新的调用，要再避让一次。
    again = manager.save_model_response(
        model_response(tool_calls=[call("fresh", "{}")], finish_reason="tool_calls"),
        context_window=128_000, include_in_context=True,
    )
    assert [c["id"] for c in again.message["tool_calls"]] == ["fresh_2"]


def test_add_message_replaces_paired_tool_result_row_in_place() -> None:
    """命中同一条调用的既有结果行时原地覆盖（真实结果顶掉占位），不新增行、不推进序号。"""

    context_store = _ContextStore(max_sequence=4)
    manager = _manager(context_store, next_sequence=5)
    manager.current_run_id = 2
    manager.add_message(_ai_message("call-1"))
    manager.add_message(
        {"role": "tool", "content": "placeholder", "tool_call_id": "call-1"},
        metadata=ToolMessageMetadata(
            status="running",
            display_data={"kind": "read-file-meta", "path": "old.txt"},
            cancel_reason="old",
        ),
    )

    outcome = manager.add_message(
        {"role": "tool", "content": "real", "tool_call_id": "call-1"},
        metadata=ToolMessageMetadata.model_validate({"status": "completed"}),
    )

    assert outcome == "replaced"
    assert len(context_store.appended) == 3
    replaced = context_store.appended[-1][2]
    assert replaced.sequence == 6
    assert replaced.include_in_context is True
    assert replaced.metadata == ToolMessageMetadata.model_validate({"status": "completed"})
    assert [entry.message.get("content") for entry in manager._entries] == ["", "real"]
    assert manager._entries[-1].metadata == ToolMessageMetadata(status="completed")
    assert manager._message_sequence == 7, "覆盖不得推进序号游标"


def test_notice_and_empty_draft_do_not_steal_the_first_visible_input_turn():
    """后台唤醒只写下空草稿后中断，同 Run 收到用户输入仍应有正常的用户气泡。"""
    from app.assistant_transport.projection.snapshot_rebuild import _turn_messages
    from app.models.message_context.session_context import SessionContextRecord

    manager = _manager(_ContextStore(0))
    values = [
        (
            {"role": "user", "content": "permissions"},
            UserMessageMetadata(kind="notice", notices=[]),
            False,
            True,
        ),
        ({"role": "assistant", "content": ""}, EmptyMessageMetadata(), True, False),
        ({"role": "user", "content": "request"}, _user_meta("request"), True, True),
        ({"role": "assistant", "content": "response"}, EmptyMessageMetadata(), True, True),
    ]
    rows = []
    for index, (message, metadata, project, included) in enumerate(values, 1):
        turn = manager._turn_for_new_row(message, metadata, project)
        rows.append(
            SessionContextRecord(
                session_id=7,
                run_id=1,
                sequence=index,
                message=message,
                metadata=metadata,
                include_in_context=included,
                project_to_transport=project,
                turn=turn,
                message_id=123 if index == 3 else None,
            )
        )
    assert [row.turn for row in rows] == [1, 1, 1, 1]
    messages = _turn_messages(rows, inherited=False)
    assert [item["role"] for item in messages] == ["user", "assistant"]
    assert messages[0]["parts"][0]["text"] == "request"
    assert messages[1]["parts"][0]["text"] == "response"


@pytest.mark.parametrize("project", [True, False], ids=["shown", "hidden"])
@pytest.mark.parametrize(
    ("kind", "visible"),
    [
        ("user_input", True),
        ("assignment", True),
        ("agent_message", True),
        ("text", True),
        ("tool_call", True),
        ("empty", False),
        ("notice", False),
        ("decision", False),
        ("background_result", False),
        ("tool_image", False),
    ],
)
def test_live_and_restored_visibility_allocate_the_same_next_turn(
    monkeypatch, kind, visible, project
):
    """恢复只看展示事实；未进入模型上下文的可见草稿也占用回合，隐藏输入与合成通知不占用。"""
    from app.models.message_context.conversation_input import InputOrigin, MessageSource

    metadata = EmptyMessageMetadata()
    message = {"role": "user", "content": kind}
    if kind in ("user_input", "assignment", "agent_message"):
        metadata = UserMessageMetadata(
            kind="agent_message" if kind == "agent_message" else "user_input",
            presentation=UserInputPresentation(text=kind),
            source=MessageSource(session_id=9, name="sender") if kind == "agent_message" else None,
            origin=InputOrigin(session_id=9, name="parent", relation="delegated")
            if kind == "assignment"
            else None,
        )
    elif kind in ("text", "empty", "tool_call"):
        message = (
            _ai_message("c1")
            if kind == "tool_call"
            else {"role": "assistant", "content": "reply" if kind == "text" else ""}
        )
    else:
        metadata = UserMessageMetadata(kind=kind, tool_call_id=None if kind == "notice" else "c1")
    live = _manager(_ContextStore(0))
    assert live._turn_for_new_row(message, metadata, project) == 1
    store = _ContextStore(1)
    row = SimpleNamespace(message=message, metadata=metadata, project_to_transport=project, turn=1)
    monkeypatch.setattr(store, "run_records", lambda *_: [row])
    monkeypatch.setattr(store, "max_turn", lambda *_: 1)
    restored = _manager(store)
    restored.begin_run(SimpleNamespace(session_id=7, id=2))
    expected = 2 if visible and project else 1
    for manager in (live, restored):
        assert (
            manager._turn_for_new_row({"role": "user", "content": "next"}, _user_meta("next"), True)
            == expected
        )


def test_empty_draft_becoming_visible_opens_next_input_turn():
    """同一草稿的后续帧首次带正文时，后来的用户输入必须开启下一回合。"""
    manager = _manager(_ContextStore(0), next_sequence=1)
    manager.current_run_id = 2
    manager.save_model_response(model_response(content=""), context_window=128_000, include_in_context=False)
    manager.save_model_response(model_response(content="visible"), context_window=128_000, include_in_context=False)
    assert (
        manager._turn_for_new_row({"role": "user", "content": "next"}, _user_meta("next"), True)
        == 2
    )
