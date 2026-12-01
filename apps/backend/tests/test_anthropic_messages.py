"""规范消息 → Anthropic 请求的转换：确定、只追加，以及各类行的形状。

Claude 的思考块绑定在它之前的整段请求上，所以这里守的核心不变量是：同一批规范消息每次转出来完全
相同；往后追加规范消息，转换结果只在末尾追加。
"""

from __future__ import annotations

import json
from typing import Any

import pytest

from app.core.llm_provider.anthropic.anthropic_messages import (
    AnthropicRequest,
    assistant_message,
    tool_input,
    visible_text,
)
from app.core.llm_provider.canonical_message import (
    ReplayOrigin,
    attach_replay_state,
    replay_payload,
    without_replay_state,
)
from app.core.llm_provider.model_factory import reasoning_text, rename_tool_call
from app.core.tool.schemas.request_tools import RequestTools
from app.models.external_tool import ExternalToolDefinition


def _schema(name: str, *, strict: bool = False) -> dict[str, Any]:
    return {
        "name": name,
        "description": f"{name} tool",
        "strict": strict,
        "parameters": {
            "type": "object",
            "properties": {},
            "required": [],
            "additionalProperties": False,
        },
    }


_MCP = ExternalToolDefinition(
    name="mcp__fx__convert",
    description="Convert currencies.",
    parameters={"type": "object", "properties": {"amount": {"type": "number"}}},
    reference={"server": "fx"},
)
_NO_TOOLS = RequestTools(schemas=(), admitted=frozenset())
# 请求发往的连接；_claude 产出的行都来自它。
_ORIGIN = ReplayOrigin(protocol="anthropic", connection_id="anthropic")


def _claude(blocks: list[dict[str, Any]], arguments: dict[int, str]) -> dict[str, Any]:
    """Claude 的原生块 → 规范行，原生块作为这个连接的回放状态挂上（与 ``_StreamedMessage.response`` 一致）。"""
    message = assistant_message(blocks, arguments)
    attach_replay_state(message, _ORIGIN, [dict(block) for block in blocks])
    return dict(message)


def _native(message: dict[str, Any]) -> list[dict[str, Any]]:
    return replay_payload(message, _ORIGIN)


def _claude_reply(
    text: str, *calls: tuple[str, str, str], thinking: str | None = None
) -> dict[str, Any]:
    """一条由 Claude 产出的 assistant 行：原生块随行保存。"""
    blocks: list[dict[str, Any]] = []
    if thinking is not None:
        blocks.append({"type": "thinking", "thinking": thinking, "signature": f"sig-{thinking}"})
    if text:
        blocks.append({"type": "text", "text": text})
    arguments = {}
    for call_id, name, raw in calls:
        arguments[len(blocks)] = raw
        blocks.append({"type": "tool_use", "id": call_id, "name": name, "input": json.loads(raw)})
    return _claude(blocks, arguments)


def _conversation() -> list[dict[str, Any]]:
    """一段覆盖各类行的对话：通知、多调用、工具图片、外部工具加载、别的协议留下的行。"""
    return [
        {"role": "system", "content": "You are cosir."},
        {"role": "user", "content": "<system_notice>fork</system_notice>"},
        {"role": "user", "content": "看看天气"},
        _claude_reply(
            "",
            ("toolu_1", "get_weather", '{"city": "Tokyo"}'),
            ("toolu_2", "get_weather", '{"city": "Paris"}'),
            thinking="plan",
        ),
        {"role": "tool", "tool_call_id": "toolu_1", "content": "sunny"},
        {"role": "tool", "tool_call_id": "toolu_2", "content": "rain"},
        {
            "role": "user",
            "content": [
                {"type": "text", "text": "<tool_image/>"},
                {"type": "image_url", "image_url": {"url": "data:image/png;base64,QUJD"}},
            ],
        },
        {"role": "user", "content": "<system_notice>配置变了</system_notice>"},
        _claude_reply("东京晴，巴黎雨。", thinking="summary"),
        {"role": "user", "content": "换算一下"},
        _claude_reply("", ("toolu_3", "tool_search", '{"names": ["mcp__fx__convert"]}')),
        {"role": "tool", "tool_call_id": "toolu_3", "content": "Loaded mcp__fx__convert"},
        {"role": "user", "content": "<system_notice>途中通知</system_notice>"},
        # 别的协议（OpenAI 协议的模型）留下的一步：没有原生块，推理原文不回传。
        {
            "role": "assistant",
            "content": "我来换算",
            "reasoning_content": "secret",
            "tool_calls": [
                {
                    "id": "call_0:x.1",
                    "type": "function",
                    "function": {"name": "mcp__fx__convert", "arguments": '{"amount": 1}'},
                }
            ],
        },
        {"role": "tool", "tool_call_id": "call_0:x.1", "content": "ok"},
        _claude_reply("完成。"),
    ]


def _tools() -> RequestTools:
    return RequestTools(
        schemas=(_schema("get_weather", strict=True), _schema("tool_search")),
        admitted=frozenset(),
        deferred_schemas=(_schema("browser_open"),),
        external_loads={"toolu_3": (_MCP,)},
    )


def _flat(request: AnthropicRequest) -> list[str]:
    """按顺序展平成「角色 + 块」的序列：只追加的转换，前一个结果必须是后一个的前缀。"""
    return [
        json.dumps([turn["role"], block], sort_keys=True, ensure_ascii=False)
        for turn in request.messages
        for block in turn["content"]
    ]


def test_same_rows_convert_to_identical_requests() -> None:
    first = AnthropicRequest.build(_conversation(), _tools(), origin=_ORIGIN)
    second = AnthropicRequest.build(_conversation(), _tools(), origin=_ORIGIN)

    assert json.dumps(first.messages, sort_keys=True) == json.dumps(second.messages, sort_keys=True)
    assert first.system == second.system and first.tools == second.tools


def test_appending_rows_never_changes_what_an_assistant_already_answered() -> None:
    """逐条追加规范消息：已经有 assistant 回应过的内容一个字节都不变，新内容只出现在它之后。

    思考块绑定在它之前的全部内容上，所以要守的是「最后一条 assistant 及其之前」这一段；它之后那一批
    还没有回应过的 user 内容可以随并入继续调整（追加定义要保持在这一批的末尾）。
    """
    rows, tools = _conversation(), _tools()
    answered: list[str] = []
    for length in range(2, len(rows) + 1):
        request = AnthropicRequest.build(rows[:length], tools, origin=_ORIGIN)
        current = _flat(request)
        assert current[: len(answered)] == answered, f"追加第 {length} 行时改动了已回应过的内容"
        roles = [turn["role"] for turn in request.messages for _ in turn["content"]]
        last_assistant = max((i for i, role in enumerate(roles) if role == "assistant"), default=-1)
        answered = current[: last_assistant + 1]
    assert answered, "对话里应有 assistant 回应"


def test_conversion_does_not_touch_the_canonical_rows() -> None:
    rows = _conversation()
    before = json.dumps(rows, sort_keys=True)

    request = AnthropicRequest.build(rows, _tools(), origin=_ORIGIN, branch=True)
    request.messages[0]["content"][0]["text"] = "mutated"

    assert json.dumps(rows, sort_keys=True) == before


def test_tool_results_lead_the_merged_user_message_and_images_follow() -> None:
    request = AnthropicRequest.build(_conversation()[:9], _tools(), origin=_ORIGIN)

    merged = request.messages[2]
    assert merged["role"] == "user"
    assert [block["type"] for block in merged["content"]] == [
        "tool_result",
        "tool_result",
        "text",
        "image",
        "text",
    ]
    assert merged["content"][0] == {
        "type": "tool_result",
        "tool_use_id": "toolu_1",
        "content": "sunny",
    }
    assert merged["content"][3]["source"] == {
        "type": "base64",
        "media_type": "image/png",
        "data": "QUJD",
    }


def test_leading_user_rows_merge_and_system_prompt_carries_the_cache_breakpoint() -> None:
    request = AnthropicRequest.build(_conversation()[:3], _NO_TOOLS, origin=_ORIGIN)

    assert request.system == [
        {"type": "text", "text": "You are cosir.", "cache_control": {"type": "ephemeral"}}
    ]
    assert request.messages == [
        {
            "role": "user",
            "content": [
                {"type": "text", "text": "<system_notice>fork</system_notice>"},
                {"type": "text", "text": "看看天气"},
            ],
        }
    ]
    assert request.tools == []


def test_claude_rows_replay_native_blocks_verbatim() -> None:
    reply = _claude_reply("", ("toolu_1", "get_weather", '{"city": "Tokyo"}'), thinking="plan")

    request = AnthropicRequest.build(
        [{"role": "user", "content": "hi"}, reply], _NO_TOOLS, origin=_ORIGIN
    )

    assert request.messages[1] == {"role": "assistant", "content": _native(reply)}
    assert request.messages[1]["content"][0] == {
        "type": "thinking",
        "thinking": "plan",
        "signature": "sig-plan",
    }


def test_rows_from_other_protocols_are_rebuilt_without_their_reasoning() -> None:
    """别的协议留下的行由正文与调用现拼；不合规的调用 id 逐字符替换，结果行用同一个 id。"""
    rows = _conversation()

    request = AnthropicRequest.build(rows, _tools(), origin=_ORIGIN)

    rebuilt = next(
        turn
        for turn in request.messages
        if turn["role"] == "assistant"
        and turn["content"][0] == {"type": "text", "text": "我来换算"}
    )
    assert rebuilt["content"][1] == {
        "type": "tool_use",
        "id": "call_0_x_1",
        "name": "mcp__fx__convert",
        "input": {"amount": 1},
    }
    assert "secret" not in json.dumps(request.messages, ensure_ascii=False)
    assert {"type": "tool_result", "tool_use_id": "call_0_x_1", "content": "ok"} in [
        block for turn in request.messages for block in turn["content"]
    ]


@pytest.mark.parametrize(
    ("arguments", "expected"),
    [('{"a": 1}', {"a": 1}), ('{"path":', {}), ("", {}), ("[1]", {}), ("null", {})],
)
def test_incomplete_arguments_become_an_empty_input(
    arguments: str, expected: dict[str, Any]
) -> None:
    assert tool_input(arguments) == expected


def test_blank_text_and_empty_results_are_not_sent() -> None:
    """Anthropic 拒绝空文本块：空白的 user 正文不发，空的工具结果不带 content，空的 assistant 行整条跳过。"""
    rows = [
        {"role": "user", "content": "问"},
        {
            "role": "assistant",
            "content": "",
            "tool_calls": [
                {"id": "c1", "type": "function", "function": {"name": "t", "arguments": "{}"}}
            ],
        },
        {"role": "tool", "tool_call_id": "c1", "content": ""},
        {"role": "user", "content": "  \n"},
        {"role": "assistant", "content": ""},
        {"role": "user", "content": "再问"},
    ]

    request = AnthropicRequest.build(rows, _NO_TOOLS, origin=_ORIGIN)

    assert request.messages == [
        {"role": "user", "content": [{"type": "text", "text": "问"}]},
        {
            "role": "assistant",
            "content": [{"type": "tool_use", "id": "c1", "name": "t", "input": {}}],
        },
        {
            "role": "user",
            "content": [
                {"type": "tool_result", "tool_use_id": "c1"},
                {"type": "text", "text": "再问"},
            ],
        },
    ]


def test_tools_declare_strict_and_deferred_builtin_tools() -> None:
    request = AnthropicRequest.build(_conversation()[:3], _tools(), origin=_ORIGIN)

    assert [
        (tool["name"], tool.get("strict"), tool.get("defer_loading")) for tool in request.tools
    ] == [
        ("get_weather", True, None),
        ("tool_search", None, None),
        ("browser_open", None, True),
    ]
    assert request.tools[0]["input_schema"] == _schema("get_weather")["parameters"]


def test_external_tools_are_added_by_value_after_the_batch_that_loaded_them() -> None:
    """追加定义的 system 消息必须紧挨下一条 assistant（或在末尾）：服务端拒绝它后面再跟 user 消息。"""
    request = AnthropicRequest.build(_conversation()[:13], _tools(), origin=_ORIGIN)

    batch, addition = request.messages[-2:]
    assert batch == {
        "role": "user",
        "content": [
            {"type": "tool_result", "tool_use_id": "toolu_3", "content": "Loaded mcp__fx__convert"},
            {"type": "text", "text": "<system_notice>途中通知</system_notice>"},
        ],
    }
    assert addition == {
        "role": "system",
        "content": [
            {
                "type": "tool_addition",
                "tool": {
                    "type": "tool_definition",
                    "definition": {
                        "name": "mcp__fx__convert",
                        "description": "Convert currencies.",
                        "input_schema": _MCP.parameters,
                    },
                },
            }
        ],
    }
    # 整段对话里，每条 system 消息后面都是 assistant 或末尾。
    full = AnthropicRequest.build(_conversation(), _tools(), origin=_ORIGIN).messages
    for index, turn in enumerate(full):
        if turn["role"] == "system":
            assert index == len(full) - 1 or full[index + 1]["role"] == "assistant"


def test_a_reloaded_tool_is_declared_again_only_when_its_definition_changed() -> None:
    """同一份定义只声明一次；服务升级后重新加载拿到新定义才再追加。与基础工具同名的不声明。"""
    newer = _MCP.model_copy(update={"description": "Convert currencies on a date."})
    shadow = _MCP.model_copy(update={"name": "get_weather"})
    tools = RequestTools(
        schemas=(_schema("get_weather"),),
        admitted=frozenset(),
        external_loads={"c1": (_MCP, shadow), "c2": (_MCP,), "c3": (newer,)},
    )
    rows: list[dict[str, Any]] = [{"role": "user", "content": "q"}]
    for call_id in ("c1", "c2", "c3"):
        rows += [
            {
                "role": "assistant",
                "content": "",
                "tool_calls": [
                    {
                        "id": call_id,
                        "type": "function",
                        "function": {"name": "tool_search", "arguments": "{}"},
                    }
                ],
            },
            {"role": "tool", "tool_call_id": call_id, "content": "loaded"},
        ]

    request = AnthropicRequest.build(rows, tools, origin=_ORIGIN)

    additions = [
        block for turn in request.messages if turn["role"] == "system" for block in turn["content"]
    ]
    assert [block["tool"]["definition"]["description"] for block in additions] == [
        "Convert currencies.",
        "Convert currencies on a date.",
    ]


def test_branch_request_caches_the_history_but_not_the_one_off_instruction() -> None:
    """支线末尾的指令只用一次：断点落在它之前的最后一块上，且不落在思考块上。"""
    rows = [*_conversation()[:9], {"role": "user", "content": "Return only JSON."}]

    main = AnthropicRequest.build(rows[:-1], _tools(), origin=_ORIGIN)
    branch = AnthropicRequest.build(rows, _tools(), origin=_ORIGIN, branch=True)

    assert branch.messages[-1] == {
        "role": "user",
        "content": [{"type": "text", "text": "Return only JSON."}],
    }
    last_history_block = branch.messages[-2]["content"][-1]
    assert last_history_block == {
        "type": "text",
        "text": "东京晴，巴黎雨。",
        "cache_control": {"type": "ephemeral"},
    }
    # 除了断点，历史部分与主线请求完全一致，才能读到主线写下的缓存。
    del last_history_block["cache_control"]
    assert branch.messages[:-1] == main.messages
    assert all("cache_control" not in block for turn in main.messages for block in turn["content"])


def test_branch_breakpoint_skips_thinking_blocks() -> None:
    only_thinking = _claude([{"type": "thinking", "thinking": "t", "signature": "s"}], {})
    rows = [
        {"role": "user", "content": "q"},
        only_thinking,
        {"role": "user", "content": "Return only JSON."},
    ]

    branch = AnthropicRequest.build(rows, _NO_TOOLS, branch=True, origin=_ORIGIN)

    assert branch.messages[0]["content"][0]["cache_control"] == {"type": "ephemeral"}
    assert "cache_control" not in branch.messages[1]["content"][0]


def test_native_blocks_become_a_canonical_message_with_raw_arguments() -> None:
    """规范消息保存模型实际产出的参数串（可能是半截），正文只取文本块。"""
    blocks = [
        {"type": "thinking", "thinking": "想一下", "signature": "s"},
        {"type": "text", "text": "先看"},
        {"type": "tool_use", "id": "toolu_9", "name": "read_file", "input": {}},
        {"type": "text", "text": "文件"},
    ]

    message = _claude(blocks, {2: '{"path": "a'})

    # 有文字的思考块是进度说明，并进正文；相邻的文本块之间不加分隔。
    assert message["content"] == "想一下\n\n先看文件"
    assert message["tool_calls"] == [
        {
            "id": "toolu_9",
            "type": "function",
            "function": {"name": "read_file", "arguments": '{"path": "a'},
        }
    ]
    assert _native(message) == blocks
    assert reasoning_text(message) == "想一下"


def test_renaming_a_call_updates_the_native_block_too() -> None:
    message = _claude(
        [
            {"type": "tool_use", "id": "dup", "name": "a", "input": {}},
            {"type": "text", "text": "x"},
            {"type": "tool_use", "id": "dup", "name": "b", "input": {}},
        ],
        {0: "{}", 2: "{}"},
    )

    rename_tool_call(message, 1, "dup_2")  # type: ignore[arg-type]

    assert [call["id"] for call in message["tool_calls"]] == ["dup", "dup_2"]
    assert [block.get("id") for block in _native(message)] == ["dup", None, "dup_2"]


def test_other_protocols_never_see_the_native_blocks() -> None:
    claude = _claude_reply("hi", thinking="t")
    plain = {"role": "user", "content": "q"}

    assert "replay_state" not in without_replay_state(claude)  # type: ignore[arg-type]
    assert without_replay_state(claude)["content"] == "t\n\nhi"  # type: ignore[arg-type]
    assert without_replay_state(plain) is plain  # type: ignore[arg-type]


def test_native_blocks_from_another_connection_are_rebuilt_not_replayed() -> None:
    """同是 Anthropic 协议、换了连接（官方 → 兼容地址）：别家的签名块不发过去，由正文与调用现拼。"""
    reply = _claude_reply("hi", ("toolu_1", "get_weather", '{"city": "Tokyo"}'), thinking="plan")
    gateway = ReplayOrigin(protocol="anthropic", connection_id="gateway")

    request = AnthropicRequest.build(
        [{"role": "user", "content": "q"}, reply], _NO_TOOLS, origin=gateway
    )

    assert request.messages[1]["content"] == [
        {"type": "text", "text": "plan\n\nhi"},
        {"type": "tool_use", "id": "toolu_1", "name": "get_weather", "input": {"city": "Tokyo"}},
    ]
    assert "sig-plan" not in json.dumps(request.messages)


def _thinking(text: str) -> dict[str, Any]:
    return {"type": "thinking", "thinking": text, "signature": "s"}


def _text(text: str) -> dict[str, Any]:
    return {"type": "text", "text": text}


_CALL = {"type": "tool_use", "id": "toolu_1", "name": "t", "input": {}}


@pytest.mark.parametrize(
    ("blocks", "expected"),
    [
        # 工具调用之前的进度说明就是旁白。
        ([_thinking("先看配置"), _CALL], "先看配置"),
        # 没有文字的思考块是推理，不出现在正文里。
        ([_thinking(""), _text("结论")], "结论"),
        ([_thinking(""), _CALL], ""),
        # 进度说明与相邻内容之间空一行；文本块之间原样相接。
        ([_thinking("甲"), _thinking("乙"), _CALL], "甲\n\n乙"),
        ([_text("前"), _thinking("中"), _text("后")], "前\n\n中\n\n后"),
        ([_text("a"), _text("b")], "ab"),
        ([{"type": "redacted_thinking", "data": "x"}, _text("ok")], "ok"),
    ],
)
def test_progress_updates_join_the_visible_text(
    blocks: list[dict[str, Any]], expected: str
) -> None:
    assert visible_text(blocks) == expected


def test_visible_text_only_grows_as_blocks_arrive() -> None:
    """流式增量取前后两次正文之差，所以正文必须只在末尾增长。"""
    arriving = [
        _thinking(""),
        _thinking("先看"),
        _text("我"),
        _text("来"),
        _CALL,
        _thinking("再跑"),
        _CALL,
    ]
    previous = ""
    for count in range(1, len(arriving) + 1):
        current = visible_text(arriving[:count])
        assert current.startswith(previous)
        previous = current
    # 第一个调用之后的进度说明不并进正文（见下一条）。
    assert previous == "先看\n\n我来"


def test_updates_between_parallel_calls_stay_out_of_the_visible_text() -> None:
    """一条响应落库后是「一段正文 + 若干调用」：调用之间的说明若并进正文，实时流与重建的排布对不上。"""
    blocks = [_thinking("先读配置"), _CALL, _thinking("再跑测试"), {**_CALL, "id": "toolu_2"}]

    message = _claude(blocks, {1: "{}", 3: "{}"})

    assert message["content"] == "先读配置"
    # 原生块仍完整保存并回放；观测里读得到全部说明。
    assert _native(message) == blocks
    assert reasoning_text(message) == "先读配置\n\n再跑测试"


def test_tool_names_from_other_protocols_are_made_acceptable() -> None:
    rows = [
        {"role": "user", "content": "q"},
        {
            "role": "assistant",
            "content": "",
            "tool_calls": [
                {
                    "id": "c1",
                    "type": "function",
                    "function": {"name": "functions.read file", "arguments": "{}"},
                }
            ],
        },
        {"role": "tool", "tool_call_id": "c1", "content": "unknown tool"},
    ]

    request = AnthropicRequest.build(rows, _NO_TOOLS, origin=_ORIGIN)

    assert request.messages[1]["content"][0]["name"] == "functions_read_file"
