"""规范消息 ⇄ OpenAI chat 请求：响应里的消息怎么收成规范消息，规范消息怎么带着回放状态发出去。

规范格式本身就是 OpenAI chat 消息，所以这里的转换很薄：响应只取公共字段（调用残片的取舍见
``assistant_message``），厂商的扩展字段由 ``OpenAIChatModel`` 作为回放状态挂上；请求时去掉回放状态的
外壳，只把同一个连接留下的扩展字段并回消息（``request_messages``）。与 ``anthropic_messages`` 对称。
"""

from __future__ import annotations

from collections.abc import Sequence
from typing import cast

from openai.types.chat import (
    ChatCompletionAssistantMessageParam,
    ChatCompletionMessageFunctionToolCallParam,
    ChatCompletionMessageParam,
    ParsedChatCompletionMessage,
)
from openai.types.chat.chat_completion_message_function_tool_call_param import Function

from app.core.llm_provider.canonical_message import (
    ReplayOrigin,
    replay_payload,
    without_replay_state,
)


def assistant_message(
    message: ParsedChatCompletionMessage[object],
) -> ChatCompletionAssistantMessageParam:
    """只丢弃缺 id 或工具名的残片；工具名与参数原样交给执行层裁决。

    SDK 流式快照可能尚缺 id/name，过滤规则对草稿和最终提交相同。不按注册表或本次请求的工具集过滤：
    不认识的名字由准入门禁给出错误观察、调用照常闭合，模型据此改正——静默丢掉会让「只调了一个不存在
    的工具」的回复被当成最终回复落定 Run。
    """
    result: ChatCompletionAssistantMessageParam = ChatCompletionAssistantMessageParam(
        role="assistant",
        content=message.content,
        refusal=message.refusal,
    )
    calls: list[ChatCompletionMessageFunctionToolCallParam] = []
    for call in message.tool_calls or []:
        call_id = call.id or ""
        function = getattr(call, "function", None)
        tool_name = getattr(function, "name", None) or ""
        if not call_id.strip() or not tool_name.strip():
            continue
        calls.append(
            ChatCompletionMessageFunctionToolCallParam(
                id=call_id,
                type="function",
                function=Function(
                    name=tool_name,
                    # 原样保留模型产出的参数串（可能是不完整 JSON，如 ``{"path":``）：完整性由执行层
                    # ``raw_arguments.decode_tool_arguments`` 判定并形成失败观察，投影层不补全、不重排、不解析。
                    # 缺失时留空串而不是 ``"{}"``，避免把残缺调用伪造成一次合法的空参数调用。
                    arguments=getattr(function, "arguments", None) or "",
                ),
            )
        )
    # 空列表不写入：``plan_tool_call_closures`` 以真值判断「本消息是否携带调用」，写空数组
    # 只会让库里的消息形状与语义不一致。
    if calls:
        result["tool_calls"] = calls
    return result


def request_messages(
    messages: Sequence[ChatCompletionMessageParam], origin: ReplayOrigin
) -> list[ChatCompletionMessageParam]:
    """规范消息 → 请求消息：去掉回放状态的外壳，``origin`` 这个连接自己留下的扩展字段原样并回消息。"""
    prepared: list[ChatCompletionMessageParam] = []
    for message in messages:
        own = replay_payload(message, origin)
        common = without_replay_state(message)
        prepared.append(cast(ChatCompletionMessageParam, {**common, **own}) if own else common)
    return prepared
