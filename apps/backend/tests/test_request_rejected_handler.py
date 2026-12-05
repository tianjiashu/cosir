"""``RequestRejected`` 全局处理器：状态码只由 ``kind`` 决定，错误体只有结构化一种，诊断细节不出后端。"""

from __future__ import annotations

import logging
from typing import Any

import pytest
from fastapi import FastAPI, Request
from fastapi.testclient import TestClient

from app.api.errors.not_found import session_not_found
from app.api.errors.request_rejected_handler import install_request_rejected_handler
from app.models.errors.input_errors import UserInputRejectedError
from app.models.errors.request_rejected import RejectionKind, RequestRejected
from app.service.attachment.image_normalizer import ImageNormalizationError
from app.service.configuration.file_store import ConfigurationRevisionConflict


class _Rejected(RequestRejected):
    code = "SAMPLE"

    def __init__(self, kind: RejectionKind) -> None:
        super().__init__("给用户看的原因", diagnostic="/secret/path missing")
        self.kind = kind


def _client(error: Exception) -> tuple[TestClient, dict[str, Any]]:
    app = FastAPI()
    install_request_rejected_handler(app)
    seen: dict[str, Any] = {}

    @app.get("/boom")
    def boom(request: Request) -> None:
        seen["request"] = request
        raise error

    @app.get("/missing")
    def missing() -> None:
        with session_not_found():
            raise KeyError(1)

    return TestClient(app, raise_server_exceptions=False), seen


@pytest.mark.parametrize(
    ("kind", "status"),
    [
        (RejectionKind.INVALID, 400),
        (RejectionKind.NOT_FOUND, 404),
        (RejectionKind.CONFLICT, 409),
        (RejectionKind.UNAVAILABLE, 503),
    ],
)
def test_kind_decides_the_status_and_body_is_structured(
    kind: RejectionKind, status: int, caplog: pytest.LogCaptureFixture
) -> None:
    client, seen = _client(_Rejected(kind))
    with caplog.at_level(logging.WARNING):
        response = client.get("/boom")
    assert response.status_code == status
    assert response.json() == {
        "detail": {"code": "SAMPLE", "message": "给用户看的原因", "retryable": False}
    }
    # 诊断细节只进日志，并标记已记录，请求日志 middleware 不再重复打印失败。
    assert "/secret/path" not in response.text
    assert "http_request_rejected" in caplog.text
    assert seen["request"].state.exception_logged is True


def test_user_input_rejection_hides_its_diagnostic() -> None:
    client, _ = _client(
        UserInputRejectedError("MODEL_GONE", "模型已删除", detail="model 7 missing")
    )
    response = client.get("/boom")
    assert response.status_code == 400
    assert response.json()["detail"] == {
        "code": "MODEL_GONE",
        "message": "模型已删除",
        "retryable": False,
    }


@pytest.mark.parametrize(
    ("code", "status", "retryable"),
    [
        ("ATTACHMENT_NOT_FOUND", 404, False),
        ("ATTACHMENT_NOT_OWNED", 409, False),
        ("ATTACHMENT_STORAGE_UNAVAILABLE", 503, True),
        ("IMAGE_CONVERSION_FAILED", 400, True),
        ("ATTACHMENT_TYPE_UNSUPPORTED", 400, False),
    ],
)
def test_attachment_errors_take_their_kind_from_the_code(
    code: str, status: int, retryable: bool
) -> None:
    client, _ = _client(ImageNormalizationError(code, "附件不可用"))
    response = client.get("/boom")
    assert response.status_code == status
    assert response.json()["detail"]["retryable"] is retryable


def test_extra_detail_is_merged_into_the_body() -> None:
    client, _ = _client(ConfigurationRevisionConflict("rev-2"))
    detail = client.get("/boom").json()["detail"]
    assert detail["code"] == "configuration_revision_conflict"
    assert detail["current_revision"] == "rev-2"


def test_not_found_maps_key_error_to_a_structured_404() -> None:
    client, _ = _client(RuntimeError("unused"))
    response = client.get("/missing")
    assert response.status_code == 404
    assert response.json() == {"detail": {"code": "SESSION_NOT_FOUND", "message": "会话不存在"}}
