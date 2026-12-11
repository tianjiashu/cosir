"""Conversation event 契约回归。

本文件只校验事件契约本身（判别式路由、字段约束、不可变性与联合穷尽性），不校验任何
投影行为——投影由后续 applier 承担。

穷尽性断言是本文件的核心价值：新增事件类型时若忘记登记进 ``WorkflowEvent`` 判别式
联合，本测试立即失败，避免「事件已定义但消费者永远收不到」的静默缺陷。
"""

from datetime import UTC, datetime
from typing import Literal, get_args

import pytest
from pydantic import BaseModel, TypeAdapter, ValidationError

from app.core.events import (
    AssistantPartClosedEvent,
    AssistantTextDeltaEvent,
    InputConsumedEvent,
    ModelResponseCommittedEvent,
    RunInitializedEvent,
    RunResultUpdatedEvent,
    RunStatusChangedEvent,
    SessionQueueChangedEvent,
    ToolCallArgumentsEvent,
    ToolCallCreatedEvent,
    ToolCallStatusChangedEvent,
    WorkflowEvent,
    WorkflowEventEnvelope,
)
from app.models.message_context.message_metadata.user_message_metadata import UserInputPresentation
from app.models.run.run_status import RunStatus

# RunInitializedEvent 的 created_at 由领域侧从 Run 记录填入；测试给固定值。
_RUN_CREATED_AT = datetime(2026, 1, 1, tzinfo=UTC)

_ADAPTER: TypeAdapter[WorkflowEvent] = TypeAdapter(WorkflowEvent)

# 每种事件的最小合法载荷与其期望类型；``type`` 是判别式路由的唯一依据。
_EVENT_PAYLOADS: list[tuple[dict[str, object], type[BaseModel]]] = [
    (
        {
            "type": "run_initialized",
            "session_id": 1,
            "run_id": 1,
            "created_at": "2026-01-01T00:00:00+00:00",
        },
        RunInitializedEvent,
    ),
    (
        {
            "type": "input_consumed",
            "session_id": 1,
            "run_id": 1,
            # 消息身份（message_queue 行 id）与确认删除那一刻的展示绑定。
            "message_id": 1,
            "presentation": {"text": "hello"},
            "turn": 1,
        },
        InputConsumedEvent,
    ),
    (
        {
            "type": "run_status_changed",
            "changed_at": "2026-01-01T00:00:01Z",
            "session_id": 1,
            "run_id": 1,
            "status": "completed",
            "end_reason": None,
        },
        RunStatusChangedEvent,
    ),
    (
        {
            "type": "run_result_updated",
            "session_id": 1,
            "run_id": 1,
            "end_reason": "structured_output_failed",
        },
        RunResultUpdatedEvent,
    ),
    (
        {
            "type": "assistant_text_delta",
            "source_sequence": 1,
            "session_id": 1,
            "run_id": 1,
            "turn": 1,
            "step_id": "step-2",
            "part": "text",
            "delta": "先看目录结构",
        },
        AssistantTextDeltaEvent,
    ),
    (
        {
            "type": "assistant_part_closed",
            "source_sequence": 1,
            "session_id": 1,
            "run_id": 1,
            "turn": 1,
            "part": "text",
        },
        AssistantPartClosedEvent,
    ),
    (
        {
            "type": "model_response_committed",
            "session_id": 1,
            "run_id": 1,
            "step_id": "step-2",
            "usage": {"input_tokens": 10, "output_tokens": 2, "total_tokens": 12},
            "context_window": 128_000,
        },
        ModelResponseCommittedEvent,
    ),
    (
        {
            "type": "tool_call_created",
            "session_id": 1,
            "run_id": 1,
            "turn": 1,
            "tool_call_id": "1:step-2:0",
            "tool_name": "read_file",
        },
        ToolCallCreatedEvent,
    ),
    (
        {
            "type": "tool_call_arguments",
            "session_id": 1,
            "run_id": 1,
            "tool_call_id": "1:step-2:0",
            "args": {},
        },
        ToolCallArgumentsEvent,
    ),
    (
        {
            "type": "tool_call_status_changed",
            "session_id": 1,
            "run_id": 1,
            "tool_call_id": "1:step-2:0",
            "result": {"status": "failed"},
        },
        ToolCallStatusChangedEvent,
    ),
]


@pytest.mark.parametrize(
    ("payload", "expected_type"),
    _EVENT_PAYLOADS,
    ids=[str(payload["type"]) for payload, _ in _EVENT_PAYLOADS],
)
def test_discriminator_routes_to_expected_type(
    payload: dict[str, object], expected_type: type[BaseModel]
) -> None:
    """``type`` 判别式必须把每种载荷精确路由到对应事件类型。

    参数:
        payload: 最小合法事件载荷。
        expected_type: 期望反序列化得到的事件类。

    返回:
        无。

    异常:
        AssertionError: 路由到错误类型时抛出（由 pytest 报告）。

    副作用:
        无；只做内存内校验。
    """

    event = _ADAPTER.validate_python(payload)
    assert type(event) is expected_type


def test_discriminator_rejects_unknown_type() -> None:
    """未知事件类型必须被判别式拒绝，而不是退化成基类或静默丢弃。

    参数:
        无。

    返回:
        无。

    异常:
        AssertionError: 未抛出 ``ValidationError`` 时抛出（由 pytest 报告）。

    副作用:
        无；只做内存内校验。
    """

    with pytest.raises(ValidationError):
        _ADAPTER.validate_python({"type": "not_a_known_event", "session_id": 1, "run_id": 1})


def test_envelope_defaults_and_optional_fields() -> None:
    """信封的可选字段必须有稳定缺省，且缺省不参与快照投影语义。

    参数:
        无。

    返回:
        无。

    异常:
        AssertionError: 缺省值与预期不一致时抛出（由 pytest 报告）。

    副作用:
        无；只做内存内校验。
    """

    event = RunInitializedEvent(created_at=_RUN_CREATED_AT, session_id=7, run_id=42)
    assert event.step_id is None
    assert event.occurred_at.tzinfo is not None
    assert event.model_dump()["session_id"] == 7


@pytest.mark.parametrize(
    "payload",
    [
        {
            "type": "user_input_appended",
            "session_id": 1,
            "run_id": 1,
            "message_id": "message-1",
            "parts": [],
        },
        {
            "type": "assistant_text_delta",
            "source_sequence": 1,
            "session_id": 1,
            "run_id": 1,
            "turn": 1,
            "part": "text",
            "delta": "",
        },
        {
            "type": "assistant_text_delta",
            "source_sequence": 1,
            "session_id": 1,
            "run_id": 1,
            "turn": 1,
            "part": "unknown",
            "delta": "x",
        },
        {
            "type": "tool_call_created",
            "session_id": 1,
            "run_id": 1,
            "turn": 1,
            "tool_call_id": "",
            "tool_name": "x",
        },
        {
            "type": "run_status_changed",
            "changed_at": "2026-01-01T00:00:01Z",
            "session_id": 1,
            "run_id": 1,
            "status": "half_done",
        },
        {
            "type": "run_initialized",
            "session_id": 0,
            "run_id": 1,
            "created_at": "2026-01-01T00:00:00+00:00",
        },
        {
            "type": "run_initialized",
            "session_id": 1,
            "run_id": 1,
            "typo_field": 1,
            "created_at": "2026-01-01T00:00:00+00:00",
        },
        {
            "type": "run_initialized",
            "session_id": 1,
            "run_id": 1,
            "images": [],
            "created_at": "2026-01-01T00:00:00+00:00",
        },
        {
            "type": "user_input_appended",
            "session_id": 1,
            "run_id": 1,
            "message_id": "message-1",
            "text": "旧契约字段",
        },
    ],
    ids=[
        "empty_user_text",
        "empty_delta",
        "unknown_part",
        "empty_tool_call_id",
        "unknown_run_status",
        "non_positive_session_id",
        "unknown_field",
        "run_initialized_user_input_fields",
        "user_text_field",
    ],
)
def test_constraints_reject_invalid_payloads(payload: dict[str, object]) -> None:
    """字段约束必须拦住空值、越界、非法枚举与拼错字段。

    参数:
        payload: 非法事件载荷。

    返回:
        无。

    异常:
        AssertionError: 非法载荷未被拒绝时抛出（由 pytest 报告）。

    副作用:
        无；只做内存内校验。
    """

    with pytest.raises(ValidationError):
        _ADAPTER.validate_python(payload)


def test_event_is_frozen() -> None:
    """事实一旦产生必须不可变，避免消费者改写后污染后续消费者。

    参数:
        无。

    返回:
        无。

    异常:
        AssertionError: 允许就地改写字段时抛出（由 pytest 报告）。

    副作用:
        无；只做内存内校验。
    """

    event = InputConsumedEvent(
        session_id=1,
        run_id=1,
        message_id=1,
        presentation=UserInputPresentation(text="hi"),
        turn=1,
    )
    with pytest.raises(ValidationError):
        event.message_id = 2


def test_run_status_uses_domain_enumeration() -> None:
    """run 状态必须复用领域枚举，不允许在事件层出现第二套状态词表。

    参数:
        无。

    返回:
        无。

    异常:
        AssertionError: 状态未解析为 ``RunStatus``、或 JSON 序列化结果
            不是稳定落库字符串时抛出（由 pytest 报告）。

    副作用:
        无；只做内存内校验。
    """

    event = RunStatusChangedEvent(
        changed_at=datetime(2026, 1, 1, 0, 0, 1, tzinfo=UTC),
        session_id=1,
        run_id=1,
        status=RunStatus.CANCELLED,
        end_reason="user_cancelled",
    )
    assert event.status is RunStatus.CANCELLED
    assert event.model_dump(mode="json")["status"] == "cancelled"
    # 稳定落库字符串必须能直接回灌为枚举，保证日志回放与测试无需构造枚举实例。
    parsed = RunStatusChangedEvent.model_validate(
        {"session_id": 1, "run_id": 1, "status": "cancelled", "changed_at": "2026-01-01T00:00:01Z"}
    )
    assert parsed.status is RunStatus.CANCELLED


def test_union_covers_every_event_type() -> None:
    """每个已定义的事件类型都必须登记进判别式联合。

    这是新增事件时的回归防线：只加类而忘记加联合，会让该事件永远无法被反序列化
    消费，且不会有任何静态报错。

    参数:
        无。

    返回:
        无。

    异常:
        AssertionError: 存在未登记或已删除的事件类型时抛出（由 pytest 报告）。

    副作用:
        无；只做类型反射。
    """

    declared = set(WorkflowEventEnvelope.__subclasses__())
    registered = set(get_args(get_args(WorkflowEvent)[0]))
    assert declared == registered


def test_every_event_type_has_a_planner() -> None:
    """联合中的每个事件类型都必须有投影 planner，否则投影时以 KeyError 暴露。

    建立工具调用要额外读工具呈现类别，由 ``plan_event`` 单独分派；「队列变了」由 projector 交给
    state service 整表重读队列，不经 planner。两者都不在表里。
    """
    from app.assistant_transport.projection.event_projection import _PLANNERS

    assert set(get_args(get_args(WorkflowEvent)[0])) == set(_PLANNERS) | {
        ToolCallCreatedEvent,
        SessionQueueChangedEvent,
    }


def test_event_type_literals_are_unique() -> None:
    """各事件的 ``type`` 字面量必须互不相同，否则判别式路由会产生歧义。

    参数:
        无。

    返回:
        无。

    异常:
        AssertionError: 出现重复的 ``type`` 字面量时抛出（由 pytest 报告）。

    副作用:
        无；只做类型反射。
    """

    literals: list[str] = []
    for member in get_args(get_args(WorkflowEvent)[0]):
        args = get_args(member.model_fields["type"].annotation)
        assert args, f"{member.__name__} 的 type 字段缺少 Literal 标注"
        literals.extend(args)
    assert len(literals) == len(set(literals))


def test_type_annotation_shape_is_literal() -> None:
    """事件的 ``type`` 字段必须是 ``Literal``，供静态判别与测试反射使用。

    参数:
        无。

    返回:
        无。

    异常:
        AssertionError: ``type`` 字段不是 ``Literal`` 标注时抛出（由 pytest 报告）。

    副作用:
        无；只做类型反射。
    """

    event: WorkflowEvent = RunInitializedEvent(created_at=_RUN_CREATED_AT, session_id=1, run_id=1)
    annotation = type(event).model_fields["type"].annotation
    assert get_args(annotation) == ("run_initialized",)
    assert isinstance(event.type, str)
    assert isinstance(get_args(Literal["run_initialized"])[0], str)


def test_run_status_event_requires_committed_timestamp() -> None:
    """事件缺少持久化时间直接失败，不能让终态耗时退化为空值。"""
    with pytest.raises(ValidationError):
        RunStatusChangedEvent.model_validate({"session_id": 1, "run_id": 1, "status": "completed"})
