"""规范消息（OpenAI chat 消息格式）自己的契约：存储读取边界的校验，以及 assistant 行上回放状态的外壳规则；
不承载消息身份、工具状态或业务恢复，也不做任何协议的线上格式转换（见各协议的 ``*_messages``）。

assistant 行除标准字段外还可能带一份回放状态 ``replay_state = {origin, payload}``：产生这条响应的厂商
要求下次请求原样发回的东西（Claude 的签名原生块、OpenAI 协议厂商的推理等扩展字段）。这里只管外壳：
按来源（协议 + 连接）决定发回还是去掉，``payload`` 对这里不透明，它的形状与含义（发回什么、给观测看
什么推理文本、调用改名时怎么跟着改）归产生它的协议实现，经 ``model_factory`` 按协议分派。

按连接而不是按协议认来源：同一协议下也可能是不同厂商（Anthropic 协议接兼容地址、OpenAI 协议接各家），
别家的推理原文或签名块不发给下一家，换来源的行只发公共的正文与调用。键名只在这里出现。
"""

from __future__ import annotations

from collections.abc import Mapping
from dataclasses import dataclass
from typing import Any, cast, get_args

from openai.types.chat import ChatCompletionMessageParam
from pydantic import TypeAdapter

from app.models.enums.model_protocol import ModelProtocol

_message_adapter: TypeAdapter[ChatCompletionMessageParam] = TypeAdapter(ChatCompletionMessageParam)

_REPLAY_STATE = "replay_state"
_PROTOCOLS: frozenset[str] = frozenset(get_args(ModelProtocol))


@dataclass(frozen=True, slots=True)
class ReplayOrigin:
    """回放状态的来源：哪种协议、哪个连接产生的；只有发回同一来源时才带上状态。"""

    protocol: ModelProtocol
    connection_id: str


def validate_message(value: Any) -> ChatCompletionMessageParam:
    """只在存储读取边界校验 SDK 消息；保留厂商扩展，消费惰性 Iterable 校验。"""
    parsed = _message_adapter.validate_python(value)
    _message_adapter.dump_python(parsed, mode="json", warnings="error")
    state = value.get(_REPLAY_STATE)
    if state is not None:
        origin = state.get("origin") if isinstance(state, dict) else None
        if (
            value["role"] != "assistant"
            or not isinstance(origin, dict)
            or origin.get("protocol") not in _PROTOCOLS
            or not isinstance(origin.get("connection_id"), str)
            or not isinstance(state.get("payload"), dict | list)
        ):
            raise ValueError(
                "replay_state 必须是 assistant 行上的 {origin: {protocol, connection_id}, payload}"
            )
    if value["role"] == "assistant" and any(
        call["type"] != "function" for call in value.get("tool_calls") or []
    ):
        raise ValueError("当前上下文只支持 function 工具调用")
    return cast(ChatCompletionMessageParam, value)


def attach_replay_state(
    message: ChatCompletionMessageParam, origin: ReplayOrigin, payload: Any
) -> None:
    """把回放状态挂到 assistant 消息上；``payload`` 为空（没有要发回的东西）时不挂。"""
    if payload:
        cast(dict[str, Any], message)[_REPLAY_STATE] = {
            "origin": {"protocol": origin.protocol, "connection_id": origin.connection_id},
            "payload": payload,
        }


def replay_state(message: Mapping[str, Any]) -> tuple[ReplayOrigin, Any] | None:
    """消息上的回放状态（来源与原样的 payload）；没有时为 ``None``。外形已在读取边界校验过。"""
    state = message.get(_REPLAY_STATE)
    if state is None:
        return None
    origin = state["origin"]
    return ReplayOrigin(protocol=origin["protocol"], connection_id=origin["connection_id"]), state[
        "payload"
    ]


def replay_payload(message: Mapping[str, Any], origin: ReplayOrigin) -> Any | None:
    """发给 ``origin`` 时这条消息该带回的 payload：来源相同才有，否则为 ``None``。"""
    state = replay_state(message)
    return state[1] if state is not None and state[0] == origin else None


def replace_replay_payload(message: ChatCompletionMessageParam, payload: Any) -> None:
    """就地换掉消息上已有的 payload（来源不变）；调用改名时由协议实现算出新的 payload。"""
    cast(dict[str, Any], message)[_REPLAY_STATE]["payload"] = payload


def without_replay_state(message: ChatCompletionMessageParam) -> ChatCompletionMessageParam:
    """去掉回放状态的副本，只剩各协议都认的公共字段；没有状态时原样返回。"""
    if _REPLAY_STATE not in message:
        return message
    return cast(
        ChatCompletionMessageParam,
        {key: value for key, value in message.items() if key != _REPLAY_STATE},
    )
