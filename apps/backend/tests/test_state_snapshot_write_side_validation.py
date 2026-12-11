"""快照契约守在写入侧：物化时整份校验、变更按触及范围校验；读取与发布只裁窗口、只拷贝窗口，不校验。"""

from __future__ import annotations

import copy
from types import SimpleNamespace
from typing import Any, cast

import pytest

from app.assistant_transport.service import conversation_state_service as state_module
from app.assistant_transport.service.conversation_state_service import (
    ConversationStateService,
)
from app.assistant_transport.state.conversation_state_composition import empty_composition
from app.assistant_transport.state.conversation_state_mutation import ConversationStateMutation
from app.assistant_transport.state.conversation_state_snapshot import (
    ConversationStateSnapshot,
    empty_snapshot,
    validate_mutated,
)
from app.common.config.constant import Constant
from app.session_runtime.session_runtime_space_registry import session_runtime_spaces

SESSION_ID = 7


def _message(index: int, role: str) -> dict[str, Any]:
    return {
        "id": f"{role}-{index}", "role": role, "turn": index // 2 + 1, "inherited": False,
        "outcome": None, "origin": None, "clientMessageId": None,
        "composition": empty_composition() if role == "assistant" else None,
        "parts": [{"type": "text", "text": f"text-{index}", "status": "completed"}],
    }


def _history(count: int) -> ConversationStateSnapshot:
    state = empty_snapshot("长对话")
    state["messages"] = cast(Any, [_message(i, "user" if i % 2 == 0 else "assistant") for i in range(count)])
    return state


@pytest.fixture(autouse=True)
def _spaces(monkeypatch: pytest.MonkeyPatch, backend_env: None) -> Any:
    monkeypatch.setattr(
        "app.session_runtime.session_runtime_space.get_session_service",
        lambda: SimpleNamespace(get_session=lambda _id: SimpleNamespace(id=SESSION_ID, workspace_id=3)),
    )
    monkeypatch.setattr(
        "app.session_runtime.session_runtime_space.get_workspace_service",
        lambda: SimpleNamespace(get_workspace=lambda _id: SimpleNamespace(id=3)),
    )
    session_runtime_spaces.close()
    yield
    session_runtime_spaces.close()


def _service_with(state: ConversationStateSnapshot) -> ConversationStateService:
    service = ConversationStateService()
    session_runtime_spaces.get_or_create(SESSION_ID).get_working_snapshot(lambda: state)
    return service


def test_read_copies_only_the_window_and_does_not_validate(monkeypatch: pytest.MonkeyPatch) -> None:
    service = _service_with(_history(3 * Constant.Transport.HISTORY_WINDOW_MESSAGES))
    monkeypatch.setattr(state_module, "validate_snapshot", lambda _state: pytest.fail("读取不应校验"))
    copied: list[int] = []
    real_deepcopy = copy.deepcopy

    def counting_deepcopy(value: Any, *args: Any) -> Any:
        if isinstance(value, dict) and "messages" in value:
            copied.append(len(value["messages"]))
        return real_deepcopy(value, *args)

    monkeypatch.setattr(state_module.copy, "deepcopy", counting_deepcopy)

    state = service.get_state(SESSION_ID)

    assert state["messageOffset"] > 0
    assert len(state["messages"]) <= Constant.Transport.HISTORY_WINDOW_MESSAGES + 1
    assert copied == [len(state["messages"])]  # 只拷贝了窗口
    state["messages"][-1]["parts"][0]["text"] = "被调用方改写"
    assert service.get_state(SESSION_ID)["messages"][-1]["parts"][0]["text"] != "被调用方改写"


def test_materialize_validates_the_rebuild_and_does_not_cache_a_violating_one(monkeypatch: pytest.MonkeyPatch) -> None:
    service = ConversationStateService()
    broken = _history(2)
    broken["title"] = None
    monkeypatch.setattr(service, "_rebuild", lambda _session_id: copy.deepcopy(broken))
    with pytest.raises(ValueError):
        service.get_state(SESSION_ID)
    assert not session_runtime_spaces.get_or_create(SESSION_ID).has_snapshot()


def test_validation_covers_only_what_a_change_touched() -> None:
    state = _history(4)
    # 另一条消息已经违约：只改第 1 条内部时不该去查它（写入侧保证的是「碰过的部分」）。
    state["messages"][3]["turn"] = 0
    inside = ConversationStateMutation("set", ("messages", 1, "parts", 0, "status"), "completed")
    validate_mutated(state, [inside])
    validate_mutated(state, [ConversationStateMutation("append-text", ("messages", 1, "parts", 0, "text"), "!")])
    validate_mutated(state, [ConversationStateMutation("set", ("background", "foregroundWaits"), [])])

    with pytest.raises(ValueError):  # 整条消息替换：与其他消息共用 id 唯一性，整份校验
        validate_mutated(state, [ConversationStateMutation("set", ("messages", 1), state["messages"][1])])
    with pytest.raises(ValueError):  # 碰到的那条违约
        validate_mutated(state, [ConversationStateMutation("set", ("messages", 3, "inherited"), False)])
    state["title"] = None
    with pytest.raises(ValueError):  # 独立的顶层字段与组只校验它自己
        validate_mutated(state, [ConversationStateMutation("set", ("title",), None)])


def test_tool_part_deliverables_are_validated_by_type() -> None:
    """工具 part 上的交付记录按 ``type`` 精确校验：字段集合随类型而定，坏条目让这次变更失败。"""
    state = _history(2)
    state["messages"][1]["parts"].append(
        cast(
            Any,
            {
                "type": "tool-call",
                "toolCallId": "c1",
                "toolName": "present_deliverables",
                "status": "completed",
                "awaitingUser": False,
            },
        )
    )
    path = ("messages", 1, "parts", 1, "deliverables")
    good = [
        {
            "type": "file",
            "key": "/ws/a.md",
            "caption": None,
            "workspacePath": "a.md",
            "absolutePath": "/ws/a.md",
            "kind": "markdown",
            "size": 3,
            "width": None,
            "height": None,
        },
        {
            "type": "directory",
            "key": "/ws/d",
            "caption": "构建产物",
            "workspacePath": "d",
            "absolutePath": "/ws/d",
        },
        {"type": "url", "key": "http://h/", "caption": None, "url": "http://h"},
    ]
    state["messages"][1]["parts"][1]["deliverables"] = good
    validate_mutated(state, [ConversationStateMutation("set", path, good)])

    for bad in (
        [{**good[0], "kind": "spreadsheet"}],
        [{**good[1], "kind": "markdown"}],
        [{"type": "url", "key": "http://h/", "caption": None}],
        [{**good[0], "size": -1}],
        [{**good[0], "width": 0}],
        [{k: v for k, v in good[0].items() if k != "height"}],
    ):
        state["messages"][1]["parts"][1]["deliverables"] = bad
        with pytest.raises(ValueError):
            validate_mutated(state, [ConversationStateMutation("set", path, bad)])


def test_tool_part_mcp_sign_in_is_validated() -> None:
    """需要登录的 MCP 服务只能是 ``{scope, server}``：坏值让这次变更失败，前端拿到的形状由此保证。"""
    state = _history(2)
    state["messages"][1]["parts"].append(
        cast(
            Any,
            {
                "type": "tool-call",
                "toolCallId": "c1",
                "toolName": "mcp__remote__echo",
                "status": "failed",
                "awaitingUser": False,
            },
        )
    )
    path = ("messages", 1, "parts", 1, "mcpSignIn")
    good = {"scope": "workspace", "server": "notion"}
    state["messages"][1]["parts"][1]["mcpSignIn"] = good
    validate_mutated(state, [ConversationStateMutation("set", path, good)])

    for bad in ({"scope": "user", "server": "notion"}, {"scope": "system"}, {**good, "extra": 1}):
        state["messages"][1]["parts"][1]["mcpSignIn"] = bad
        with pytest.raises(ValueError):
            validate_mutated(state, [ConversationStateMutation("set", path, bad)])


@pytest.mark.parametrize(
    "composition",
    [
        None,
        {"sections": []},
        # 复制范围越界同样会读到不存在的 part。
        {"final": True, "answer": [5], "sections": []},
        # 下标越界：前端会去读一个不存在的 part。
        {"final": False, "answer": [], "sections": [{"kind": "text", "zone": "body", "parts": [5]}]},
        {"final": False, "answer": [], "sections": [{"kind": "text", "zone": "body", "parts": []}]},
        {"final": False, "answer": [], "sections": [{"kind": "poem", "zone": "body", "parts": [0]}]},
        # 末尾区段后面不能再有别的。
        {
            "final": False,
            "answer": [],
            "sections": [
                {"kind": "next-step", "zone": "footer", "parts": [0]},
                {"kind": "text", "zone": "body", "parts": [0]},
            ],
        },
    ],
)
def test_reply_composition_is_validated(composition) -> None:
    state = _history(2)
    change = ConversationStateMutation("set", ("messages", 1, "composition"), composition)
    change.apply_to(state)
    with pytest.raises(ValueError, match="composition"):
        validate_mutated(state, [change])


def test_tool_part_widget_is_validated() -> None:
    state = _history(2)
    part: dict[str, Any] = {
        "type": "tool-call", "toolCallId": "c1", "toolName": "show_widget",
        "status": "completed", "awaitingUser": False,
    }
    state["messages"][1]["parts"].append(cast(Any, part))
    path = ("messages", 1, "parts", 1, "widget")
    good = {"title": "flow", "code": "<p>x</p>", "height": 40, "screenshot": None}
    ConversationStateMutation("set", path, good).apply_to(state)
    validate_mutated(state, [ConversationStateMutation("set", path, good)])
    for bad in ({**good, "height": 0}, {**good, "code": ""}, {"title": "flow"}):
        state["messages"][1]["parts"][1]["widget"] = cast(Any, bad)
        with pytest.raises(ValueError, match="widget"):
            validate_mutated(state, [ConversationStateMutation("set", path, bad)])
