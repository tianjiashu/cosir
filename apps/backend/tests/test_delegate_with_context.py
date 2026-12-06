# ruff: noqa: F811 - ``derived`` 夹具从 test_reporting 导入后作参数
"""带上下文的委派：真实 actor、ReAct、delegate_task、派生汇报与隔离 SQLite；模型是按输入路由的确定性替身。

验证的是这条能力成立的几件事：副本的请求前缀与发起方逐字节相同（接上提示词缓存）、它是挂在发起方所有权
子树下的只读委派、需要用户界面的工具被准入拒绝、结论照常汇报，后续 ``session_send`` 沿用它自己的身份。
"""

import asyncio
import json

from app.service import depends
from tests.model_fixtures import stream_frames
from tests.test_reporting import (  # noqa: F401 - derived 是夹具
    _call,
    _child_id,
    _runs,
    _send,
    _settle,
    _until,
    derived,
)

COPY_TASK = "copy-task"


class _ForkingModel:
    """父：说一句再带上下文委派，读到汇报后（可选）给副本追加一条消息；副本：先试一次提问，再答完。"""

    def __init__(self, *, follow_up: bool = False) -> None:
        self.follow_up = follow_up
        self.requests: list[tuple[list[dict], list[str]]] = []
        self.child_gate = asyncio.Event()  # 夹具收尾时放行；这里不用它挡住谁

    async def stream(self, messages, *, tools):
        self.requests.append(([dict(m) for m in messages], [t["name"] for t in tools.schemas]))
        inputs = [str(m.get("content")) for m in messages if m["role"] == "user"]
        tools_done = [m for m in messages if m["role"] == "tool"]
        child = any(COPY_TASK in text and 'relation="delegated"' in text for text in inputs)
        if child:
            asked = any(m.get("tool_call_id") == "child-ask" for m in tools_done)
            if "more" in inputs[-1] and 'relation="delegated"' in inputs[-1]:
                frames = stream_frames([{"content": "copy more done"}])
            elif not asked:
                question = {"questions": [{"question": "Which one?", "options": ["a", "b"]}]}
                frames = stream_frames(
                    [{"tool_calls": [_call("child-ask", "ask_user", question)]}],
                    finish_reason="tool_calls",
                )
            else:
                frames = stream_frames([{"content": "copy done"}])
        elif not tools_done:
            call = _call(
                "call-copy",
                "delegate_task",
                {"context": "fork", "agent_name": "copy", "message": COPY_TASK},
            )
            frames = stream_frames(
                [{"content": "found the cause in a.py"}, {"tool_calls": [call]}],
                finish_reason="tool_calls",
            )
        elif self.follow_up and len(tools_done) == 1 and any("report=" in t for t in inputs):
            # session_send 是延迟工具：先取定义，再调用。
            call = _call("call-search", "tool_search", {"query": "select:session_send"})
            frames = stream_frames([{"tool_calls": [call]}], finish_reason="tool_calls")
        elif self.follow_up and len(tools_done) == 2:
            child_id = json.loads(str(tools_done[0]["content"]))["child_session_id"]
            call = _call("call-send", "session_send", {"session_id": child_id, "message": "more"})
            frames = stream_frames([{"tool_calls": [call]}], finish_reason="tool_calls")
        else:
            frames = stream_frames([{"content": "parent done"}])
        for frame in frames:
            yield frame

    async def close(self):
        pass


def _derived(session_id: int):
    return depends.get_session_service().list_derived_sessions(session_id)


def _requests_of(model: _ForkingModel, child: bool):
    return [
        (messages, tools)
        for messages, tools in model.requests
        if any(
            COPY_TASK in str(m.get("content")) and 'relation="delegated"' in str(m.get("content"))
            for m in messages
            if m["role"] == "user"
        )
        == child
    ]


async def test_a_context_copy_is_a_read_only_child_that_shares_the_parents_prefix(derived):
    derived.model = _ForkingModel()
    _send(derived.parent.id, derived.model_config.id, "start")
    await _until(derived.parent.id, lambda: _derived(derived.parent.id))
    child_id = _child_id(derived.parent.id)
    await _until(child_id, lambda: _runs(child_id) and _runs(child_id)[-1].status == "completed")
    await _until(
        derived.parent.id,
        lambda: len(_runs(derived.parent.id)) == 2 and _runs(derived.parent.id)[-1].final_output == "parent done",
    )
    await _settle(child_id, derived.parent.id)

    child = depends.get_session_service().get_session(child_id)
    parent = depends.get_session_service().get_session(derived.parent.id)
    assert child.session_type == "delegated" and child.deriver_session_id == parent.id
    assert child.extra.fork is not None and child.extra.deriving_call_id == "call-copy"
    assert child.tool_surface == parent.tool_surface

    # 接上缓存：副本第一次请求的前缀就是发起方发出委派的那次请求，工具列表一字不差。
    [(parent_first, parent_tools), *_] = _requests_of(derived.model, child=False)
    [(child_first, child_tools), *_] = _requests_of(derived.model, child=True)
    assert child_tools == parent_tools
    assert child_first[: len(parent_first)] == parent_first
    # 当前回合到发起调用为止都在：父 Agent 这一步说的话与它的委派调用。
    copied = child_first[len(parent_first)]
    assert copied["role"] == "assistant" and copied["content"] == "found the cause in a.py"

    # 只读：提问被准入拒绝，副本换成在最终回复里交代，结论照常汇报给发起方。
    refused = [
        m
        for messages, _ in _requests_of(derived.model, child=True)
        for m in messages
        if m.get("tool_call_id") == "child-ask"
    ]
    assert refused and "not available" in str(refused[-1]["content"])
    assert _runs(child_id)[-1].final_output == "copy done"
    assert _runs(derived.parent.id)[-1].final_output == "parent done"


async def test_a_follow_up_to_a_context_copy_keeps_its_own_identity(derived):
    """``session_send`` 给带上下文的委派追加消息：它没有子 Agent 配置，新 Run 沿用自己上一个 Run 的身份。"""
    derived.model = _ForkingModel(follow_up=True)
    _send(derived.parent.id, derived.model_config.id, "start")
    await _until(derived.parent.id, lambda: _derived(derived.parent.id))
    child_id = _child_id(derived.parent.id)
    await _until(child_id, lambda: len(_runs(child_id)) == 2 and _runs(child_id)[-1].status == "completed")
    await _settle(child_id, derived.parent.id)

    first, second = _runs(child_id)
    assert second.final_output == "copy more done"
    assert (second.agent_id, second.model_config_id) == (first.agent_id, first.model_config_id)
    assert first.agent_id == _runs(derived.parent.id)[0].agent_id
