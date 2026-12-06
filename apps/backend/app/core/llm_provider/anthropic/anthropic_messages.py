"""规范消息 ⇄ Anthropic Messages 请求：消息怎么合并、工具怎么声明、缓存断点放哪。

Claude 把思考块签了名，绑定在它之前的整段请求（系统提示词、工具声明、全部消息）上：再次请求时只要
之前的任何一处变了，这些块就失效。所以这里的转换必须是确定的、只追加的——同一批规范消息每次转出来
逐字节相同，往后追加规范消息时，已经有 assistant 回应过的部分一个字节都不变。凡是会让这部分变形的
规则（重排、按当前状态取舍）都不能写在这里。

assistant 行由同一个连接上的 Claude 产出时，原生块列表就是它的回放状态（见 ``canonical_message``），回放时
原样发回；其他协议或其他连接产出的行由规范字段现拼（别家的签名块发给这个地址会被拒或丢弃）。
"""

from __future__ import annotations

import copy
import json
import re
from collections.abc import Mapping, Sequence
from dataclasses import dataclass
from typing import Any, cast

from openai.types.chat import ChatCompletionAssistantMessageParam, ChatCompletionMessageParam
from openai.types.shared_params import FunctionDefinition

from app.common.message_content import content_to_text
from app.core.llm_provider.canonical_message import ReplayOrigin, replay_payload
from app.core.tool.schemas.request_tools import RequestTools

_CACHE = {"type": "ephemeral"}
# Anthropic 的调用 id 与工具名只接受这些字符；别的协议留下的（如带 ``.``、``:`` 的）逐字符替换成 ``_``。
_INVALID_ID_CHARACTER = re.compile(r"[^a-zA-Z0-9_-]")
_DATA_URL = re.compile(r"^data:(?P<media_type>[^;,]+);base64,(?P<data>.*)$", re.DOTALL)


@dataclass(frozen=True, slots=True)
class AnthropicRequest:
    """一次请求里由对话决定的三段：系统提示词、工具声明、消息。"""

    system: list[dict[str, Any]]
    tools: list[dict[str, Any]]
    messages: list[dict[str, Any]]

    @classmethod
    def build(
        cls,
        messages: Sequence[ChatCompletionMessageParam],
        tools: RequestTools,
        *,
        origin: ReplayOrigin,
        branch: bool = False,
    ) -> AnthropicRequest:
        """由规范消息与本次请求的工具集构造；``origin`` 是发往的连接，只有它自己留下的原生块原样回放。

        ``branch`` 为真表示支线请求：最后一条规范消息是只用这一次的指令，不该被写进缓存，所以把断点
        放在它之前的最后一块上，读主线已经写下的缓存；主线请求不在这里放消息断点，由请求顶层的自动
        缓存负责（断点自动落在最后一块）。
        """
        system = [
            {"type": "text", "text": content_to_text(message.get("content"))}
            for message in messages
            if message["role"] == "system"
        ]
        if system:
            system[-1]["cache_control"] = _CACHE
        conversation = [message for message in messages if message["role"] != "system"]
        turns = cls._turns(conversation[:-1] if branch else conversation, tools, origin)
        if branch and conversation:
            cls._mark_cache(turns)
            turns.extend(cls._turns(conversation[-1:], tools, origin))
        return cls(system=system, tools=cls._tools(tools), messages=turns)

    @staticmethod
    def _mark_cache(turns: list[dict[str, Any]]) -> None:
        """在最后一个能带断点的块上放缓存断点；思考块与追加定义不能带，往前找。"""
        for turn in reversed(turns):
            if turn["role"] == "system":
                continue
            for block in reversed(turn["content"]):
                if block["type"] not in {"thinking", "redacted_thinking"}:
                    block["cache_control"] = _CACHE
                    return

    @classmethod
    def _tools(cls, tools: RequestTools) -> list[dict[str, Any]]:
        """基础工具照常声明；内置延迟工具一并声明并标 ``defer_loading``。

        Claude 调不了没声明过的工具，所以内置延迟工具不能像 OpenAI 协议那样只留在 ``tool_search`` 的结果
        文字里。它们的集合随 Session 固化，全部声明后这一段不再变化；``defer_loading`` 让定义不占上下文，
        模型仍要先经 ``tool_search`` 看到定义才会调用。延迟工具占 strict 名额，所以一律不开 strict。
        """
        return [
            *(cls._tool(schema, strict=bool(schema.get("strict"))) for schema in tools.schemas),
            *(
                {**cls._tool(schema, strict=False), "defer_loading": True}
                for schema in tools.deferred_schemas
            ),
        ]

    @staticmethod
    def _tool(schema: FunctionDefinition, *, strict: bool) -> dict[str, Any]:
        tool: dict[str, Any] = {
            "name": schema["name"],
            "description": schema.get("description", ""),
            "input_schema": schema.get("parameters") or {"type": "object", "properties": {}},
        }
        if strict:
            tool["strict"] = True
        return tool

    @classmethod
    def _turns(
        cls,
        messages: Sequence[ChatCompletionMessageParam],
        tools: RequestTools,
        origin: ReplayOrigin,
    ) -> list[dict[str, Any]]:
        """规范消息按顺序转成 Anthropic 的消息。

        两条 assistant 之间的 tool 行与 user 行并成一条 user 消息：``tool_result`` 块必须紧跟发起调用
        的那条 assistant，所以结果块在前，其余内容（通知、用户输入、工具图片）按原顺序在后。规范上下文
        里 tool 行本来就排在这些 user 行之前，这个排法不会重排已发出的内容。

        外部工具（MCP）用一条 ``system`` 消息按值追加定义，放在加载它的那一批内容之后、下一条 assistant
        之前：服务端要求这种消息后面紧跟 assistant 或位于末尾，所以不能夹在结果与其余内容之间（实测
        400）。同一批后来又并入内容时它会跟着后移，但那时这一批还没有 assistant 回应过，没有思考块
        绑定在它上面；一旦有了回应，这一批就不再变化。
        """
        turns: list[dict[str, Any]] = []
        results: list[dict[str, Any]] = []
        additions: list[dict[str, Any]] = []
        rest: list[dict[str, Any]] = []
        # 基础工具的定义固化在工具列表里，外部工具不能覆盖它；外部工具记下最近一次声明的定义。
        base = {schema["name"] for schema in tools.schemas}
        declared: dict[str, dict[str, Any]] = {}

        def flush() -> None:
            if results or rest:
                turns.append({"role": "user", "content": [*results, *rest]})
            if additions:
                turns.append({"role": "system", "content": [*additions]})
            results.clear()
            additions.clear()
            rest.clear()

        for message in messages:
            if message["role"] == "assistant":
                blocks = cls._assistant_blocks(message, origin)
                # 没有任何内容的 assistant 行（空正文、无调用）整条不发，前后的 user 内容并在一起。
                if blocks:
                    flush()
                    turns.append({"role": "assistant", "content": blocks})
            elif message["role"] == "tool":
                call_id = message["tool_call_id"]
                result: dict[str, Any] = {
                    "type": "tool_result",
                    "tool_use_id": cls._call_id(call_id),
                }
                text = content_to_text(message.get("content"))
                if text.strip():
                    result["content"] = text
                results.append(result)
                for loaded in tools.external_loads.get(call_id, ()):
                    definition = {
                        "name": loaded.name,
                        "description": loaded.description,
                        "input_schema": loaded.parameters,
                    }
                    # 同一份定义只声明一次；重新加载拿到了新定义（服务升级）才再追加，模型以最近一次为准。
                    if loaded.name in base or declared.get(loaded.name) == definition:
                        continue
                    declared[loaded.name] = definition
                    additions.append(
                        {
                            "type": "tool_addition",
                            "tool": {"type": "tool_definition", "definition": definition},
                        }
                    )
            else:
                rest.extend(cls._user_blocks(message.get("content")))
        flush()
        return turns

    @classmethod
    def _assistant_blocks(
        cls, message: ChatCompletionMessageParam, origin: ReplayOrigin
    ) -> list[dict[str, Any]]:
        """这个连接上的 Claude 产出的行原样回放原生块；其他来源的行由正文与调用现拼（推理与签名不带过来）。"""
        native = replay_payload(message, origin)
        if native is not None:
            return copy.deepcopy(native)
        blocks: list[dict[str, Any]] = []
        text = content_to_text(message.get("content"))
        if text.strip():
            blocks.append({"type": "text", "text": text})
        for call in cast(ChatCompletionAssistantMessageParam, message).get("tool_calls") or []:
            function = call["function"]  # type: ignore[typeddict-item]
            blocks.append(
                {
                    "type": "tool_use",
                    "id": cls._call_id(call["id"]),
                    # 别的协议的模型可能幻觉出带点号、空格的工具名；Anthropic 只接受这些字符。
                    "name": _INVALID_ID_CHARACTER.sub("_", function["name"])[:64] or "_",
                    "input": tool_input(function["arguments"]),
                }
            )
        return blocks

    @staticmethod
    def _user_blocks(content: Any) -> list[dict[str, Any]]:
        """user 行的正文块；空白文本不发（Anthropic 拒绝空文本块）。图片此时已解析成 data URL。"""
        if isinstance(content, str):
            return [{"type": "text", "text": content}] if content.strip() else []
        blocks: list[dict[str, Any]] = []
        for part in content or []:
            if part["type"] == "text":
                if part["text"].strip():
                    blocks.append({"type": "text", "text": part["text"]})
            elif part["type"] == "image_url":
                url = part["image_url"]["url"]
                inline = _DATA_URL.match(url)
                source = (
                    {"type": "url", "url": url}
                    if inline is None
                    else {"type": "base64", **inline.groupdict()}
                )
                blocks.append({"type": "image", "source": source})
            else:
                raise ValueError(f"无法转换为 Anthropic 内容块的消息片段类型：{part['type']}")
        return blocks

    @staticmethod
    def _call_id(call_id: str) -> str:
        return _INVALID_ID_CHARACTER.sub("_", call_id)


def tool_input(arguments: str) -> dict[str, Any]:
    """工具参数串 → ``tool_use`` 块的 ``input``；残缺或不是对象的参数发空对象。

    Anthropic 要求 ``input`` 是对象，而被截断的调用只有半截 JSON。执行层照原始参数串给出失败观察，
    模型从结果里知道这次调用没成，这里只需给一个稳定的占位。
    """
    try:
        value = json.loads(arguments)
    except ValueError:
        return {}
    return value if isinstance(value, dict) else {}


def visible_text(blocks: Sequence[Mapping[str, Any]]) -> str:
    """一条响应里给用户看的文字：文本块，加上工具调用之间的进度说明。

    Claude 5.x 把「刚发现了什么、接下来做什么」这类说明放在思考块里返回；请求里选的是只回传这类说明
    （``display: "updates"``，推理本身不回传），所以有文字的思考块就是进度说明，按出现顺序并进正文，
    与相邻内容之间空一行。只随块的到来在末尾增长，流式增量因此可以直接取前后两次结果之差。

    只取第一个工具调用之前的进度说明：一条响应落库后是「一段正文 + 若干调用」，并行调用之间的说明
    若也并进正文，实时流里它排在前一个调用之后、重建时却排在全部调用之前，两边对不上。
    """
    text, previous_is_update, called = "", None, False
    for block in blocks:
        called = called or block["type"] == "tool_use"
        update = block["type"] == "thinking"
        if update and called:
            continue
        part = (
            block.get("thinking" if update else "text")
            if update or block["type"] == "text"
            else None
        )
        if not part:
            continue
        if previous_is_update is not None and (update or previous_is_update):
            text += "\n\n"
        text += part
        previous_is_update = update
    return text


def assistant_message(
    blocks: Sequence[Mapping[str, Any]], arguments: Mapping[int, str]
) -> ChatCompletionAssistantMessageParam:
    """Claude 的原生块 → 规范 assistant 消息（只有公共字段；原生块由调用方作为回放状态挂上）。

    ``arguments`` 是各 ``tool_use`` 块（按块下标）由流增量拼出的原始参数串：规范格式保存模型实际产出的
    字符串（可能是半截 JSON），参数是否完整由执行层判定。正文见 ``visible_text``。
    """
    message = ChatCompletionAssistantMessageParam(role="assistant", content=visible_text(blocks))
    calls = [
        {
            "id": block["id"],
            "type": "function",
            "function": {"name": block["name"], "arguments": arguments.get(index, "")},
        }
        for index, block in enumerate(blocks)
        if block["type"] == "tool_use"
    ]
    if calls:
        message["tool_calls"] = calls  # type: ignore[typeddict-item]
    return message
