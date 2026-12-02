"""Anthropic 协议预热用的罐装应答：替代网络，让 ``AnthropicChatModel.warm_up`` 离线走一遍真实的请求与流累计路径。

SDK 的响应模型推迟构建，每种事件与内容块第一次被校验或 ``model_dump`` 时才构建，所以流里要有实现会碰到的
每一种（思考与签名、正文、工具调用与参数增量、带用量的收尾）；少了哪种，第一次真遇到它时仍在事件循环上
付构建的代价。支线（``complete_json``）同样走流式接口，两次请求回同一段流。
"""

from __future__ import annotations

import json
from typing import Any

import httpx2

_EVENTS: list[dict[str, Any]] = [
    {
        "type": "message_start",
        "message": {
            "id": "warm-up",
            "type": "message",
            "role": "assistant",
            "model": "warm-up",
            "content": [],
            "stop_reason": None,
            "stop_sequence": None,
            "usage": {"input_tokens": 1, "output_tokens": 0},
        },
    },
    {
        "type": "content_block_start",
        "index": 0,
        "content_block": {"type": "thinking", "thinking": "", "signature": ""},
    },
    {
        "type": "content_block_delta",
        "index": 0,
        "delta": {"type": "thinking_delta", "thinking": "…"},
    },
    {
        "type": "content_block_delta",
        "index": 0,
        "delta": {"type": "signature_delta", "signature": "s"},
    },
    {"type": "content_block_stop", "index": 0},
    {"type": "content_block_start", "index": 1, "content_block": {"type": "text", "text": ""}},
    {"type": "content_block_delta", "index": 1, "delta": {"type": "text_delta", "text": "{}"}},
    {"type": "content_block_stop", "index": 1},
    {
        "type": "content_block_start",
        "index": 2,
        "content_block": {
            "type": "tool_use",
            "id": "toolu_warm_up",
            "name": "warm_up",
            "input": {},
        },
    },
    {
        "type": "content_block_delta",
        "index": 2,
        "delta": {"type": "input_json_delta", "partial_json": "{}"},
    },
    {"type": "content_block_stop", "index": 2},
    {
        "type": "message_delta",
        "delta": {"stop_reason": "tool_use", "stop_sequence": None},
        "usage": {"output_tokens": 1},
    },
    {"type": "message_stop"},
]
_STREAM = "".join(f"event: {event['type']}\ndata: {json.dumps(event)}\n\n" for event in _EVENTS)


def respond(_request: httpx2.Request) -> httpx2.Response:
    """``httpx2.MockTransport`` 的处理函数：每次请求都回同一段 SSE。"""
    return httpx2.Response(200, headers={"content-type": "text/event-stream"}, text=_STREAM)
