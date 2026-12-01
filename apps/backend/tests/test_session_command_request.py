"""Session 级命令 wire schema：字段校验与到领域对象的映射。"""

import pytest
from pydantic import ValidationError

from app.assistant_transport.request import DecisionRequest, SendMessageRequest


def _message(text: str = "hello", **extra: object) -> dict[str, object]:
    return {"role": "user", "parts": [{"type": "text", "text": text}], **extra}


def _send(**overrides: object) -> SendMessageRequest:
    return SendMessageRequest.model_validate(
        {
            "message": _message(),
            "modelConfigId": "test/m1",
            "clientMessageId": "pending-1",
            **overrides,
        }
    )


def test_send_maps_command() -> None:
    command = _send().to_run_command()
    assert command.text == "hello"


def test_text_parts_are_joined_and_images_map_to_asset_ids() -> None:
    image_id = "a" * 64
    request = SendMessageRequest.model_validate(
        {
            "message": {
                "role": "user",
                "parts": [
                    {"type": "text", "text": "前"},
                    {
                        "type": "image",
                        "image": f"cosir-attachment://{image_id}",
                    },
                    {"type": "text", "text": "后"},
                ],
            },
            "modelConfigId": "test/m1",
            "clientMessageId": "pending-2",
        }
    )

    command = request.to_run_command()

    assert command.text == "前\n后"
    assert command.image_asset_ids == [image_id]


@pytest.mark.parametrize(
    "overrides",
    [
        {"delivery": "immediate"},
        {"runId": 1},
        {"modelConfigId": ""},
        # 客户端 id 是前端对账乐观消息的唯一依据，必须带上。
        {"clientMessageId": ""},
        # 附件不再有独立字段：本机文件与工作区引用是正文里的胶囊。
        {"message": _message(attachments=[])},
    ],
)
def test_send_rejects_invalid_fields(overrides: dict[str, object]) -> None:
    with pytest.raises(ValidationError):
        _send(**overrides)


@pytest.mark.parametrize("effort", [None, "low", "medium", "high", "xhigh", "max"])
def test_reasoning_effort_uses_run_domain_values(effort: str | None) -> None:
    assert _send(reasoningEffort=effort).reasoningEffort == effort


@pytest.mark.parametrize("effort", ["ultra", "", "HIGH", 1, True])
def test_invalid_reasoning_effort_is_rejected(effort: object) -> None:
    with pytest.raises(ValidationError, match="reasoningEffort"):
        _send(reasoningEffort=effort)


def test_decision_carries_no_tool_specific_address() -> None:
    """调用由路径里的 tool_call_id 寻址，请求体只有决定本身。"""
    decision = DecisionRequest.model_validate({"decision": "reject", "feedback": "换个分工"})

    assert (decision.decision, decision.feedback) == ("reject", "换个分工")


def test_decision_carries_the_tool_declared_payload_as_is() -> None:
    """载荷的形状归工具声明，请求模型只收原样 JSON，由决定入口按工具校验。"""
    decision = DecisionRequest.model_validate({"decision": "approve", "data": {"answers": {}}})

    assert decision.data == {"answers": {}}


@pytest.mark.parametrize(
    "payload",
    [
        {"decision": "force_reject"},
        {"decision": "abort"},
        {"decision": "approve", "tool_call_id": "c1"},
    ],
)
def test_decision_rejects_unknown_shapes(payload: dict[str, object]) -> None:
    with pytest.raises(ValidationError):
        DecisionRequest.model_validate(payload)
