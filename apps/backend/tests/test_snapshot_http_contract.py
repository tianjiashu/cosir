"""真实 FastAPI 响应序列化回归；直接调用路由无法发现运行时类型引用缺失。"""

import asyncio

from fastapi.testclient import TestClient

from app.app import app
from app.assistant_transport.state.conversation_state_composition import empty_composition
from app.assistant_transport.state.conversation_state_snapshot import empty_snapshot
from app.service import depends
from tests.http_test_support import TRUSTED_HEADERS


def test_history_uses_real_storage_over_http(backend_env, tmp_path):
    workspace = depends.get_workspace_crud().create("http-contract", str(tmp_path))
    session = depends.get_session_crud().create(workspace.id, "snapshot-contract")
    client = TestClient(app, headers=TRUSTED_HEADERS)
    page = client.get(f"/sessions/{session.id}/assistant/messages?end=0")
    assert page.status_code == 200, page.text
    assert page.json() == {"messages": [], "messageOffset": 0, "revision": 0}


def test_nested_tool_parts_serialize_through_actual_routes():
    """服务替身控制载荷；路由、依赖解析和 Pydantic 响应序列化保持真实。"""
    from app.assistant_transport.api import get_assistant_transport_service

    state = empty_snapshot()
    state["messages"] = [
        {
            "id": "assistant-1",
            "role": "assistant",
            "turn": 1,
            "inherited": False,
            "outcome": None,
            "clientMessageId": None,
            "origin": None,
            "composition": empty_composition(),
            "parts": [
                {
                    "type": "tool-call",
                    "toolCallId": "denied",
                    "toolName": "write_file",
                    "status": "failed",
                    "awaitingUser": False,
                    "error": "本轮禁用",
                }
            ],
        }
    ]

    class Source:
        def get_history_page(self, session_id, end):
            return {"messages": state["messages"], "messageOffset": 0, "revision": 0}

    app.dependency_overrides[get_assistant_transport_service] = Source
    try:
        client = TestClient(app, headers=TRUSTED_HEADERS)
        response = client.get("/sessions/1/assistant/messages?end=1")
        assert response.status_code == 200, response.text
        part = response.json()["messages"][0]["parts"][0]
        assert part["toolName"] == "write_file"
        assert part["status"] == "failed"
    finally:
        del app.dependency_overrides[get_assistant_transport_service]


def test_snapshot_json_schema_resolves_runtime_types():
    from pydantic import TypeAdapter

    from app.assistant_transport.state.conversation_state_snapshot import ConversationStateSnapshot

    schema = TypeAdapter(ConversationStateSnapshot).json_schema()
    assert schema["$defs"]["ConversationStateReplyComposition"]["required"] == ["final", "answer", "sections"]
    # 放在哪由后端排好，前端拿不到工具的位置声明。
    assert "presentation" not in schema["$defs"]["ConversationStateToolCallPart"]["properties"]


async def test_history_page_carries_the_revision_of_the_last_published_frame(backend_env, tmp_path):
    """历史页与帧共用一个序列：页带读取那一刻已发布到的帧号，前端据此分辨在途增量是否已含在页里。"""
    workspace = depends.get_workspace_crud().create("revision-contract", str(tmp_path))
    session = depends.get_session_crud().create(workspace.id, "revision-contract")
    states = depends.get_conversation_state_service()
    subscriber, unsubscribe, first = states.subscribe_with_snapshot(session.id, asyncio.get_running_loop())
    try:
        assert states.get_history_page(session.id, 0)["revision"] == first.revision

        states.refresh_terminal_permission(session.id, "full_access")
        frame = await asyncio.wait_for(subscriber.get(), 2)
        assert frame.revision == first.revision + 1
        assert states.get_history_page(session.id, 0)["revision"] == frame.revision
    finally:
        unsubscribe()


async def test_revision_stays_monotonic_across_unload_resubscribe_republish_and_delete(backend_env, tmp_path):
    """帧号跨工作副本卸载与重建、重新订阅、撤回后的整份重发都只往上走；页号始终等于最后发出的号。"""
    from app.session_runtime.session_runtime_space_registry import session_runtime_spaces

    workspace = depends.get_workspace_crud().create("revision-lifecycle", str(tmp_path))
    session = depends.get_session_crud().create(workspace.id, "revision-lifecycle")
    states = depends.get_conversation_state_service()

    subscriber, unsubscribe, first = states.subscribe_with_snapshot(session.id, asyncio.get_running_loop())
    states.refresh_terminal_permission(session.id, "full_access")
    published = (await asyncio.wait_for(subscriber.get(), 2)).revision
    assert published == first.revision + 1
    unsubscribe()  # 最后一个订阅者离开、没有 Run：工作副本卸载
    assert not session_runtime_spaces.get_or_create(session.id).has_snapshot()

    _, unsubscribe, again = states.subscribe_with_snapshot(session.id, asyncio.get_running_loop())  # 重建
    assert again.revision == published == states.get_history_page(session.id, 0)["revision"]
    unsubscribe()

    subscriber, unsubscribe, _ = states.subscribe_with_snapshot(session.id, asyncio.get_running_loop())
    states.republish_from_canonical(session.id)
    republished = await asyncio.wait_for(subscriber.get(), 2)
    assert republished.kind == "full" and republished.revision == published + 1
    assert states.get_history_page(session.id, 0)["revision"] == republished.revision
    unsubscribe()

    session_runtime_spaces.mark_deleted(session.id)
    states.release_deleted_session(session.id)
    assert session.id not in states._revisions
