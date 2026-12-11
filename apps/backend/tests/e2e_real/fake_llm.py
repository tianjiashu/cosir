"""OpenAI 兼容的流式假模型：按最后一条「用户」输入里的指令决定怎么答，供真实后端端到端测试。

指令（写在用户消息里）：
- ``say:<n>``          流式吐 n 块正文（每块间隔 DELAY 秒）后结束。
- ``tool``             先调 execute_terminal（echo），看到工具结果后答 "tool done"。
- ``approve``          调 execute_terminal 并申请 in_sandbox 提权（请求批准模式下会出审批卡）。
- ``delegate``         调 delegate_task；子会话收到任务后答 "child result"；父看到汇报后答 "parent saw report"。
- ``slow``             吐 400 块正文，用来测停止。
- ``batch:<n>:<lines>`` 一条响应同时发 n 个 ``seq 1 <lines>`` 终端调用（同批均分篇幅，E3）。
- ``bgmix``            7 个前台 ``seq 1 20000`` 加 1 个后台 ``sleep 1; seq 1 200000``（后台结论沿用启动时的份额）。
其他：答 "ok"。标题支线等非流式请求一律回一个短标题。
每次流式请求记一行到 REQUEST_LOG：``last``（最后一条消息）、``last_user``（最后一条 user 正文）与
``tool``（本次请求里全部工具结果 ``{call_id: content}``），便于核对模型实际读到了什么。
"""

from __future__ import annotations

import asyncio
import json
import os
import re
import sys
import time
import uuid

import uvicorn
from starlette.applications import Starlette
from starlette.requests import Request
from starlette.responses import JSONResponse, StreamingResponse
from starlette.routing import Route

DELAY = float(os.environ.get("FAKE_DELAY", "0.05"))
LOG = os.environ.get("REQUEST_LOG")


def _texts(messages: list[dict]) -> list[str]:
    out = []
    for m in messages:
        c = m.get("content")
        if isinstance(c, list):
            c = " ".join(p.get("text", "") for p in c if isinstance(p, dict))
        out.append(f"{m['role']}:{c or ''}")
    return out


def _chunk(delta: dict, finish: str | None = None) -> str:
    body = {
        "id": "chatcmpl-fake",
        "object": "chat.completion.chunk",
        "created": int(time.time()),
        "model": "fake",
        "choices": [{"index": 0, "delta": delta, "finish_reason": finish}],
    }
    return f"data: {json.dumps(body)}\n\n"


def _usage() -> str:
    body = {
        "id": "chatcmpl-fake",
        "object": "chat.completion.chunk",
        "created": int(time.time()),
        "model": "fake",
        "choices": [],
        "usage": {"prompt_tokens": 10, "completion_tokens": 5, "total_tokens": 15},
    }
    return f"data: {json.dumps(body)}\n\n"


def _call(name: str, args: dict) -> dict:
    return {
        "index": 0,
        "id": f"call_{uuid.uuid4().hex[:8]}",
        "type": "function",
        "function": {"name": name, "arguments": json.dumps(args)},
    }


def _delegate(message: str) -> dict:
    args = {
        "child_agent_id": "general-purpose",
        "agent_name": "helper",
        "message": message,
        "context": "fresh",
    }
    return _call("delegate_task", args)


def _terminal_call(index: int, command: str, background: bool | None = None) -> dict:
    args = {
        "command": command,
        "intent": f"cmd {index}",
        "escalation": None,
        "shell": "auto",
        "timeout": None,
        "workdir": None,
        "background": background,
    }
    return {
        "index": index,
        "id": f"call_{index:02d}_{uuid.uuid4().hex[:6]}",
        "type": "function",
        "function": {"name": "execute_terminal", "arguments": json.dumps(args)},
    }


def _batch_plan(last_user: str) -> list[dict] | None:
    """同批多调用的指令；不是这类指令时为 ``None``。"""
    if "bgmix" in last_user:
        return [_terminal_call(i, "seq 1 20000") for i in range(7)] + [
            _terminal_call(7, "sleep 1; seq 1 200000", True)
        ]
    m = re.search(r"batch:(\d+):(\d+)", last_user)
    if m:
        return [_terminal_call(i, f"seq 1 {m.group(2)}") for i in range(int(m.group(1)))]
    return None


def _plan(messages: list[dict]) -> tuple[list[str], list[dict] | None]:
    """返回（正文块，工具调用）。"""
    users = [m for m in messages if m["role"] == "user"]
    last_user = _texts(users[-1:])[0] if users else ""
    all_text = "\n".join(_texts(messages))
    has_tool_result = (
        any(m["role"] == "tool" for m in messages[messages.index(users[-1]) :]) if users else False
    )
    escalation = re.search(r"escalate(-child)?:([^\s<\"]+)", last_user)
    if escalation and not has_tool_result and "<agent_message" not in last_user:
        target = escalation.group(2)
        if escalation.group(1):
            return ["delegating "], [_delegate(f"escalate:{target}")]
        args = {
            "command": f"echo ran >> {target}",
            "intent": "write outside the workspace",
            "escalation": "in_sandbox",
            "shell": "auto",
            "timeout": None,
            "workdir": None,
            "background": None,
        }
        return ["asking "], [_call("execute_terminal", args)]
    if "<agent_message" in last_user and "escalate-child:" in all_text:
        return ["child ", "refused"], None
    batch = None if has_tool_result or "<background_result" in last_user else _batch_plan(last_user)
    if batch:
        return [], batch
    if (
        "<agent_message" in last_user
        and "delegated task" in all_text
        and "child result" not in last_user
    ):
        return ["child ", "result"], None
    if "delegate" in all_text and "child result" in all_text:
        return ["parent ", "saw ", "report"], None
    if "<background_result" in last_user:
        return ["bg ", "seen"], None
    for key, cmd, extra in [
        ("bigout", "seq 1 200000", {}),
        ("bgcmd", "sleep 0.5; echo bg-finished", {"background": True}),
        (
            "sandboxed",
            "echo to-stderr > /dev/stderr && f=$(mktemp) && rm $f"
            " && python3 -c 'import pty; pty.openpty()' && echo sandbox-ok",
            {},
        ),
        (
            "forkbomb",
            "trap '' HUP TERM; python3 -c 'import os, time\nend = time.time() + 8\n"
            "while time.time() < end:\n    if os.fork(): os._exit(0)' forkmark & "
            "i=0; while [ $i -lt 4000 ]; do sleep 4 & i=$((i+1)); done; sleep 30",
            {},
        ),
    ]:
        if key in last_user and not has_tool_result:
            args = {
                "command": cmd,
                "intent": key,
                "escalation": None,
                "shell": "auto",
                "timeout": None,
                "workdir": None,
                "background": None,
                **extra,
            }
            return [key + " "], [_call("execute_terminal", args)]
    if "regex" in last_user and not has_tool_result:
        return ["searching "], [
            _call(
                "search_content",
                {
                    "pattern": "(a+)+$",
                    "path": ".",
                    "file_glob": None,
                    "limit": 20,
                    "offset": 0,
                    "context": 0,
                },
            )
        ]
    if "prefill" in last_user and not has_tool_result:
        return ["filling "], [
            _call("terminal_write", {"terminal_id": None, "command": "echo prefilled-by-agent"})
        ]
    if "say:" in last_user:
        n = int(re.search(r"say:(\d+)", last_user).group(1))
        return [f"w{i} " for i in range(n)], None
    if "slow" in last_user:
        return [f"s{i} " for i in range(400)], None
    if "delegate" in last_user and not has_tool_result:
        return ["delegating "], [_delegate("delegated task: reply")]
    if "tool" in last_user and not has_tool_result:
        return ["running "], [
            _call(
                "execute_terminal",
                {
                    "command": "echo hello-from-worker",
                    "intent": "echo",
                    "escalation": None,
                    "shell": "auto",
                    "timeout": None,
                    "workdir": None,
                    "background": None,
                },
            )
        ]
    if has_tool_result:
        return ["tool ", "done"], None
    return ["ok"], None


async def completions(request: Request):
    payload = await request.json()
    messages = payload.get("messages", [])
    if LOG:
        with open(LOG, "a") as fh:  # noqa: ASYNC230 —— 测试替身，一行追加写不值得进线程
            users = [m for m in messages if m["role"] == "user"]
            fh.write(
                json.dumps(
                    {
                        "stream": payload.get("stream"),
                        "last": _texts(messages[-1:]),
                        "last_user": _texts(users[-1:])[0][len("user:") :] if users else "",
                        "tool": {
                            m["tool_call_id"]: _texts([m])[0][len("tool:") :]
                            for m in messages
                            if m["role"] == "tool"
                        },
                    }
                )
                + "\n"
            )
    if not payload.get("stream"):
        return JSONResponse(
            {
                "id": "chatcmpl-fake",
                "object": "chat.completion",
                "created": int(time.time()),
                "model": "fake",
                "choices": [
                    {
                        "index": 0,
                        "message": {"role": "assistant", "content": "Fake title"},
                        "finish_reason": "stop",
                    }
                ],
                "usage": {"prompt_tokens": 1, "completion_tokens": 1, "total_tokens": 2},
            }
        )
    chunks, calls = _plan(messages)

    async def gen():
        yield _chunk({"role": "assistant", "content": ""})
        for text in chunks:
            await asyncio.sleep(DELAY)
            yield _chunk({"content": text})
        if calls:
            await asyncio.sleep(DELAY)
            yield _chunk({"tool_calls": calls})
            yield _chunk({}, "tool_calls")
        else:
            yield _chunk({}, "stop")
        yield _usage()
        yield "data: [DONE]\n\n"

    return StreamingResponse(gen(), media_type="text/event-stream")


async def models(_request: Request):
    return JSONResponse({"object": "list", "data": [{"id": "fake", "object": "model"}]})


app = Starlette(
    routes=[
        Route("/v1/chat/completions", completions, methods=["POST"]),
        Route("/v1/models", models, methods=["GET"]),
    ]
)

if __name__ == "__main__":
    uvicorn.run(app, host="127.0.0.1", port=int(sys.argv[1]), log_level="warning")
