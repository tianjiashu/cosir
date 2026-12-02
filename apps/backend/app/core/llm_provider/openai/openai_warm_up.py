"""OpenAI 协议预热用的罐装应答：替代网络，让 ``OpenAIChatModel.warm_up`` 离线走一遍真实的请求与解析路径。

应答覆盖实现会碰到的各种形状（推理扩展字段、正文、工具调用、只带用量的末片、非流式完成），SDK 才会把
这些类型都初始化一遍；少了哪种，第一次真遇到它时仍在事件循环上付初始化的代价。
"""

from __future__ import annotations

import json
from typing import Any

import httpx

_COMPLETION_HEAD = {"id": "warm-up", "created": 0, "model": "warm-up"}
_USAGE = {"prompt_tokens": 1, "completion_tokens": 1, "total_tokens": 2}


def respond(request: httpx.Request) -> httpx.Response:
    """``httpx.MockTransport`` 的处理函数：流式请求回 SSE，其余回一个 JSON 完成对象。"""
    if json.loads(request.content).get("stream"):
        chunks = [
            _chunk({"role": "assistant", "reasoning_content": "…", "content": "ok"}),
            _chunk(
                {
                    "tool_calls": [
                        {
                            "index": 0,
                            "id": "call_warm_up",
                            "type": "function",
                            "function": {"name": "warm_up", "arguments": "{}"},
                        }
                    ]
                }
            ),
            _chunk({}, finish_reason="tool_calls"),
            {**_COMPLETION_HEAD, "object": "chat.completion.chunk", "choices": [], "usage": _USAGE},
        ]
        body = "".join(f"data: {json.dumps(chunk)}\n\n" for chunk in chunks) + "data: [DONE]\n\n"
        return httpx.Response(200, headers={"content-type": "text/event-stream"}, text=body)
    return httpx.Response(
        200,
        json={
            **_COMPLETION_HEAD,
            "object": "chat.completion",
            "choices": [
                {
                    "index": 0,
                    "finish_reason": "stop",
                    "message": {"role": "assistant", "content": "{}"},
                }
            ],
            "usage": _USAGE,
        },
    )


def _chunk(delta: dict[str, Any], finish_reason: str | None = None) -> dict[str, Any]:
    return {
        **_COMPLETION_HEAD,
        "object": "chat.completion.chunk",
        "choices": [{"index": 0, "delta": delta, "finish_reason": finish_reason}],
    }
