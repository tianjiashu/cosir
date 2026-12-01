"""Session 级命令对「Session 不存在」的统一契约：一律 404，不是 500 也不是 409。

前端会在 Session 刚被删除、界面还留着旧卡片或排队消息时发出这些命令（看板停止、终端卡片停止、
队列里的立即发送与删除）。``cancel_tool_call`` 曾绕开 ``_accept`` 让 ``KeyError`` 冒成 500；
排队命令曾把「Session 不存在」说成 ``MESSAGE_CONSUMED``。
"""

import logging

import pytest
from fastapi.testclient import TestClient

from app.app import app
from app.service import depends
from app.session_runtime.session_runtime_space_registry import session_runtime_spaces
from tests.http_test_support import TRUSTED_HEADERS

pytestmark = pytest.mark.usefixtures("backend_env")

_MISSING = 987654


def _client() -> TestClient:
    return TestClient(app, headers=TRUSTED_HEADERS, raise_server_exceptions=False)


@pytest.mark.parametrize(
    ("method", "path"),
    [
        ("post", f"/sessions/{_MISSING}/tool-calls/call-x/cancel"),
        ("post", f"/sessions/{_MISSING}/tool-calls/call-x/background"),
        ("delete", f"/sessions/{_MISSING}/queued-messages/1"),
        ("post", f"/sessions/{_MISSING}/queued-messages/1/send-now"),
        ("post", f"/sessions/{_MISSING}/resume"),
        ("post", f"/sessions/{_MISSING}/cancel"),
        ("post", f"/sessions/{_MISSING}/tool-calls/call-x/dismiss-proposal"),
    ],
)
def test_commands_on_missing_session_are_404(method: str, path: str) -> None:
    response = getattr(_client(), method)(path)

    assert response.status_code == 404
    assert session_runtime_spaces.get(_MISSING) is None


def test_cancel_tool_call_without_target_is_structured_409(tmp_path) -> None:
    workspace = depends.get_workspace_crud().create("w", str(tmp_path))
    session = depends.get_session_crud().create(workspace.id, "t")

    response = _client().post(f"/sessions/{session.id}/tool-calls/call-x/cancel")

    assert response.status_code == 409
    assert response.json()["detail"]["code"] == "TOOL_CALL_NOT_CANCELLABLE"


def test_proposal_card_commands_report_an_unavailable_proposal_as_409(tmp_path) -> None:
    """提议卡的冲突是命令冲突；✕（Transport）与开始（会话接口）的错误体是同一种形状。"""
    workspace = depends.get_workspace_crud().create("w", str(tmp_path))
    session = depends.get_session_crud().create(workspace.id, "t")

    dismissed = _client().post(f"/sessions/{session.id}/tool-calls/call-x/dismiss-proposal")
    started = _client().post(f"/sessions/{session.id}/tool-calls/call-x/start-session")

    assert dismissed.status_code == 409
    assert dismissed.json()["detail"]["code"] == "PROPOSAL_UNAVAILABLE"
    assert started.status_code == 409
    assert started.json()["detail"]["code"] == "PROPOSAL_UNAVAILABLE"
    assert dismissed.json()["detail"].keys() == started.json()["detail"].keys()


def test_queued_refresh_on_deleted_session_is_silent(tmp_path, caplog) -> None:
    """删除与排队命令交错时，迟到的排队刷新静默返回：不报异常、不物化 space。"""
    workspace = depends.get_workspace_crud().create("w", str(tmp_path))
    session = depends.get_session_crud().create(workspace.id, "t")
    session_runtime_spaces.mark_deleted(session.id)
    caplog.set_level(logging.INFO)

    depends.get_conversation_state_service().refresh_queued_messages(session.id)

    assert not [record for record in caplog.records if record.levelno >= logging.WARNING]
    assert session_runtime_spaces.get(session.id) is None
