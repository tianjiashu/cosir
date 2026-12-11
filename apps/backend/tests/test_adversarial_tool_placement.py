"""对抗用例：每个工具只声明一次「调用放在哪」之后，真正做成的提议、挂起、恢复、撤回、分叉与子 Agent 汇报还对不对。

与 ``test_adversarial_reply_composition`` 分工：那里的随机剧本没有先加载延迟工具，``start_session`` 从没成功过；
这里先 ``tool_search``，并在运行途中替用户处理提议。
"""

from __future__ import annotations

import asyncio
import contextlib
import random
from datetime import UTC, datetime
from pathlib import Path
from typing import Any

import pytest

from app.assistant_transport.projection.event_projection import project_event
from app.assistant_transport.projection.snapshot_rebuild import rebuild_snapshot
from app.assistant_transport.request.configuration_proposal_request import (
    ApplyConfigurationRequest,
    ProposalItemSelection,
)
from app.assistant_transport.request.session_command_request import ProposalHereRequest
from app.assistant_transport.service.assistant_transport_service import AssistantTransportService
from app.assistant_transport.state.conversation_state_snapshot import (
    empty_snapshot,
    validate_snapshot,
)
from app.core.events import (
    RunInitializedEvent,
    ToolCallArgumentsEvent,
    ToolCallCreatedEvent,
    ToolCallStatusChangedEvent,
)
from app.models.mcp_sign_in_target import MCPSignInTarget
from app.models.message_context.message_metadata.assistant_message_metadata import (
    AssistantMessageMetadata,
)
from app.models.message_context.message_metadata.tool_message_metadata import (
    ToolMessageMetadata,
    ToolResultFacts,
)
from app.models.message_context.session_context import SessionContextRecord
from app.models.run.run_record import RunRecord
from app.models.session.session_command_errors import SessionCommandConflictError
from app.models.session.session_record import SessionRecord
from app.service import depends
from app.session_runtime.session_runtime_space_registry import session_runtime_spaces as spaces
from tests.model_fixtures import stream_frames
from tests.placement_fixtures import PLACEMENTS
from tests.test_adversarial_reply_composition import (
    Env,
    body_texts,
    call,
    deliver,
    edit,
    offer,
    outline,
    read,
    says,
    send_and_settle,
    settle,
    show,
    wait_until,
)

_FOOTER = ["changes", "configuration", "proposals", "sign-ins", "next-step"]


def load() -> Any:
    """两种提议都是延迟工具：先加载，后面的调用才会真的执行。"""
    query = {"query": "select:propose_configuration,start_session", "max_results": 5}
    return says("", call("tool_search", query, "load"))


def configure(call_id: str, content: str = "规则", index: int = 0) -> dict[str, Any]:
    change = {"type": "document", "document": "global_instructions", "content": content}
    return call("propose_configuration", {"title": "改全局指令", "changes": [change], "secrets": []}, call_id, index)


def side(call_id: str, index: int = 0, context: str = "fresh") -> dict[str, Any]:
    args = {"title": "另开", "message": "去做", "context": context, "initiation": "own_initiative"}
    if context == "fresh":
        args["background"] = "背景" * 45
    return call("start_session", args, call_id, index)


def footer(reply: dict[str, Any]) -> list[tuple[str, str]]:
    return [(kind, content) for zone, kind, content in outline(reply) if zone == "footer"]


def final_output(session_id: int) -> str | None:
    run = depends.get_session_service().require_current_run(session_id)
    assert run is not None
    return run.final_output


# ---- 随机对话：提议真的做成，途中由用户处理 ----


class _Script:
    def __init__(self, seed: int) -> None:
        self.rng = random.Random(seed)  # noqa: S311 - 只为可复现地拼剧本
        self.calls = 0

    def steps(self, count: int) -> list[Any]:
        endings: list[list[Any]] = [
            [says("最终")],
            [says("")],
            [RuntimeError("boom")],
            [([{"content": "半截"}], None), says("完整")],
            [([{"content": "截断"}], "length")],
        ]
        return [self._response() for _ in range(count)] + self.rng.choice(endings)

    def _response(self) -> Any:
        """一条回复里话与调用交错，有时调用之后还有话。"""
        deltas: list[dict[str, Any]] = []
        for index in range(self.rng.choice([1, 1, 1, 2, 3])):
            if text := self.rng.choice(["", "\n", "说话", "讲讲"]):
                deltas.append({"content": text})
            deltas.append({"tool_calls": [self._call(index)]})
        if self.rng.random() < 0.2:
            deltas.append({"content": "尾巴"})
        return deltas, "tool_calls"

    def _call(self, index: int) -> dict[str, Any]:
        self.calls += 1
        call_id, title = f"c{self.calls}", self.rng.choice(["甲", "乙"])
        return self.rng.choice(
            [
                show("<p>ok x</p>", call_id, title, index),
                show("<p>BAD x</p>", call_id, title, index),
                edit("BAD", "ok", call_id, title, index),
                deliver(self.rng.choice(["a.txt", "missing.txt"]), call_id, index),
                offer(call_id, index),
                read("a.txt", call_id, index),
                call("mcp__gone__tool", {}, call_id, index),
                call("write_file", {"path": f"n{self.calls}.txt", "content": "1"}, call_id, index),
                configure(call_id, self.rng.choice(["规则一", "规则二"]), index),
                configure(call_id, "规则三", index),
                call("propose_configuration", {"title": ""}, call_id, index),
                side(call_id, index),
                side(call_id, index),
                call("wait_messages", {}, call_id, index),
            ]
        )


async def _user_acts(env: Env, rng: random.Random) -> str:
    """用户此刻做的一件事；卡片已处理过时命令被拒是正常结果。"""
    transport, session_id = AssistantTransportService(), env.session.id
    action = rng.choice(["apply", "dismiss-config", "here", "dismiss-side", "user", "agent", "cancel"])
    tool = {"apply": "propose_configuration", "dismiss-config": "propose_configuration"}.get(action, "start_session")
    done = [
        part["toolCallId"]
        for reply in env.replies()
        for part in reply["parts"]
        if part["type"] == "tool-call" and part["toolName"] == tool and part["status"] == "completed"
    ]
    if action == "user":
        env.send("插话")
    elif action == "agent":
        env.send_agent("来信")
    elif action == "cancel":
        await transport.cancel(session_id)
    elif done:
        target, model = rng.choice(done), env.model_config.id
        try:
            if action == "apply":
                request = ApplyConfigurationRequest(
                    items=[ProposalItemSelection(id="i1")], secrets={}, modelConfigId=model
                )
                await transport.apply_configuration(session_id, target, request)
            elif action == "dismiss-config":
                await transport.dismiss_configuration(session_id, target)
            elif action == "here":
                await transport.do_proposal_here(session_id, target, ProposalHereRequest(modelConfigId=model))
            else:
                await transport.dismiss_proposal(session_id, target)
        except SessionCommandConflictError:
            return f"{action}-refused"
    await asyncio.sleep(0.03)
    return action


def _assert_each_call_has_one_place(env: Env) -> None:
    """末尾顺序固定；提议不在两处出现：做成了只在末尾，没做成只在过程里留一行。"""
    for reply in env.replies():
        kinds = [kind for kind, _ in footer(reply)]
        assert kinds == sorted(kinds, key=_FOOTER.index)
        for index, part in enumerate(reply["parts"]):
            if part["type"] != "tool-call" or part["toolName"] not in ("propose_configuration", "start_session"):
                continue
            zones = [section["zone"] for section in reply["composition"]["sections"] if index in section["parts"]]
            assert zones == (["footer"] if part["status"] == "completed" else ["process"])


# 目的：提议做成之后的状态变化（应用、不要、在这里做、被取代）、插话、来信、停止、恢复、撤回任意组合，
# 实时与重新打开一致、清单没有一刻过期。潜在缺陷：结局写在已落定的旧回复上时漏重算；运行中出现的卡片在落定时重复或换位。
@pytest.mark.parametrize("seed", range(12))
async def test_random_conversations_with_real_proposals(backend_env, tmp_path, monkeypatch, seed) -> None:
    script = _Script(seed)
    (tmp_path / "a.txt").write_text("x")
    box: list[Env] = []
    steps = script.steps(6)

    def interrupted(step: Any) -> Any:
        async def frames():
            # 停止要等执行者收尾，不能在它自己的请求里等。
            task = asyncio.get_running_loop().create_task(_user_acts(box[0], script.rng))
            await asyncio.wait({task}, timeout=0.3)
            if isinstance(step, Exception):
                raise step
            for frame in stream_frames(step[0], finish_reason=step[1]):
                yield frame
            await task

        return frames

    for _ in range(2):
        index = script.rng.randrange(len(steps))
        if not callable(steps[index]):
            steps[index] = interrupted(steps[index])
    env = Env(tmp_path, monkeypatch, [load(), *steps, *script.steps(3), *script.steps(3), *[says("完")] * 30])
    box.append(env)
    try:
        status = await send_and_settle(env, "开始")
        env.check()
        for _ in range(3):
            if status in ("cancelled", "failed"):
                await spaces.get(env.session.id).actor.resume()
            else:
                inputs = [message for message in env.live()["messages"] if message["role"] == "user"]
                if inputs and script.rng.random() < 0.4:
                    # 挂起中，或最新一条是来信：本就不能撤回。
                    with contextlib.suppress(SessionCommandConflictError):
                        await AssistantTransportService().withdraw(env.session.id, int(inputs[-1]["id"]))
                    env.check()
                await _user_acts(env, script.rng)
            await asyncio.sleep(0.05)
            status = await settle(env)
            env.check()
        _assert_each_call_has_one_place(env)
    finally:
        await env.close()


# ---- 末尾卡片何时出现 ----


# 目的：挂起时两种提议都在、改动卡与下一步还没有；用户此时应用，Run 在同一条回复里续跑，卡片不消失、不重复。
# 潜在缺陷：应用发出的隐藏输入被当成新回合，原回复提前落定，改动卡与下一步在 Agent 还没说完时冒出来。
async def test_proposals_are_usable_while_the_reply_waits(backend_env, tmp_path, monkeypatch) -> None:
    question = {
        "questions": [
            {
                "header": "范围",
                "question": "改哪些？",
                "options": [{"label": "全部", "description": "都改"}, {"label": "一个", "description": "只改一个"}],
                "multi_select": False,
            }
        ]
    }
    steps = [
        load(),
        says("先写文件", call("write_file", {"path": "n.txt", "content": "1"}, "w")),
        says("建议这样配置", configure("g"), side("s", 1), offer("o", 2)),
        says("先问一句", call("ask_user", question, "q")),
        says("收到，继续"),
    ]
    env = Env(tmp_path, monkeypatch, steps)
    try:
        assert await send_and_settle(env, "开始") == "suspended", outline(env.replies()[0])
        env.check()
        assert footer(env.replies()[0]) == [("configuration", "g"), ("proposals", "s")]
        request = ApplyConfigurationRequest(
            items=[ProposalItemSelection(id="i1")], secrets={}, modelConfigId=env.model_config.id
        )
        await AssistantTransportService().apply_configuration(env.session.id, "g", request)
        await env.until("completed")
        env.check()
        [reply] = env.replies()
        assert [kind for kind, _ in footer(reply)] == ["changes", "configuration", "proposals", "next-step"]
        assert body_texts(reply) == ["建议这样配置", "收到，继续"]
    finally:
        await env.close()


# 目的：停在「提议的参数写到一半」：只在过程里留一行，不画空卡；恢复后重新提议，只有做成的那次在末尾。
# 潜在缺陷：中断草稿里的调用没有结果行，冷重建与实时给它不同的位置。
async def test_stopping_while_a_proposal_is_being_written(backend_env, tmp_path, monkeypatch) -> None:
    writing = asyncio.Event()

    async def half_written():
        partial = call("propose_configuration", '{"title": "改', "g1")  # type: ignore[arg-type]
        for frame in stream_frames([{"content": "建议"}, {"tool_calls": [partial]}]):
            yield frame
            if frame.tool_delta:
                writing.set()
                await asyncio.sleep(30)

    env = Env(tmp_path, monkeypatch, [load(), half_written, says("重新提", configure("g2")), says("请在卡片上应用")])
    try:
        env.send()
        await wait_until(writing.is_set)
        await AssistantTransportService().cancel(env.session.id)
        await env.until("cancelled")
        env.check()
        [reply] = env.replies()
        assert (footer(reply), body_texts(reply)) == ([], [])
        assert outline(reply)[-1] == ("process", "calls", "g1")
        assert reply["composition"]["final"] is False
        assert [reply["parts"][at]["text"] for at in reply["composition"]["answer"]] == ["建议"]

        await spaces.get(env.session.id).actor.resume()
        await env.until("completed")
        env.check()
        [reply] = env.replies()
        assert footer(reply) == [("configuration", "g2")]
        assert body_texts(reply) == ["重新提", "请在卡片上应用"]
    finally:
        await env.close()


# 目的：需要登录在运行中就提示，同一服务只提示一次，失败的调用在过程里各留一行；MCP 工具不在注册表里也照此。
# 潜在缺陷：只有落定才给，用户等到回复结束才知道要登录；实时与冷重建不同。
def test_sign_ins_appear_while_running_and_survive_a_refresh() -> None:
    now = datetime(2026, 11, 18, tzinfo=UTC)
    results = [("c1", "workspace"), ("c2", "workspace"), ("c3", "system")]
    live = empty_snapshot()
    project_event(RunInitializedEvent(session_id=7, run_id=1, created_at=now), live, PLACEMENTS)
    calls, rows = [], []
    for at, (call_id, scope) in enumerate(results, start=2):
        facts = ToolResultFacts(mcp_sign_in=MCPSignInTarget(scope=scope, server="gh"))
        metadata = ToolMessageMetadata(status="failed", facts=facts)
        name = "mcp__gh__search"
        for event in (
            ToolCallCreatedEvent(session_id=7, run_id=1, tool_call_id=call_id, tool_name=name, turn=1),
            ToolCallArgumentsEvent(session_id=7, run_id=1, tool_call_id=call_id, args={}),
            ToolCallStatusChangedEvent(session_id=7, run_id=1, tool_call_id=call_id, result=metadata),
        ):
            project_event(event, live, PLACEMENTS)
        calls.append({"id": call_id, "type": "function", "function": {"name": name, "arguments": "{}"}})
        rows.append(_row(at, {"role": "tool", "tool_call_id": call_id, "content": "x"}, metadata))
    validate_snapshot(live)
    spoken = {"role": "assistant", "content": "", "tool_calls": calls}
    rows.insert(0, _row(1, spoken, AssistantMessageMetadata(stop="tool_use")))
    session = SessionRecord(id=7, workspace_id=1, title="x", current_run_id=1, created_at=now, updated_at=now)
    run = RunRecord(id=1, session_id=7, status="running", created_at=now, updated_at=now)
    cold = rebuild_snapshot(session, [run], rows, PLACEMENTS)
    for state in (live, cold):
        assert outline(state["messages"][0]) == [("process", "calls", "c1,c2,c3"), ("footer", "sign-ins", "c1,c3")]
    assert live["messages"][0]["composition"] == cold["messages"][0]["composition"]


def _row(sequence: int, message: dict[str, Any], metadata: Any) -> SessionContextRecord:
    return SessionContextRecord(
        session_id=7, run_id=1, sequence=sequence, include_in_context=True, message=message, metadata=metadata, turn=1
    )


# ---- 分叉 ----


# 目的：按提议带着上下文开出的会话，发起它的那次调用与同批调用在新会话里没有结果：只在过程里留一行，不画一张点不了的卡；
# 更早做成的提议与下一步照常在末尾。潜在缺陷：只看工具声明，把没继承到结果的提议也放进末尾。
async def test_a_started_fork_does_not_show_the_card_that_started_it(backend_env, tmp_path, monkeypatch) -> None:
    steps = [
        load(),
        says("配置说明", configure("g1"), offer("o1", 1)),
        says("引出", show("<p>图</p>", "w")),
        says("要不要另开", side("s", context="fork"), configure("g2", "规则二", 1), offer("o2", 2)),
        says("完"),
        says("子会话答"),
        says("知道了"),
    ]
    env = Env(tmp_path, monkeypatch, steps)
    try:
        await send_and_settle(env, "开始")
        env.check()
        started = await asyncio.to_thread(
            depends.get_session_proposal_service().start_proposed, env.session.id, "s"
        )
        await wait_until(lambda: depends.get_session_service().require_current_run(started.id) is not None)
        await settle(env, started.id)
        inherited = env.replies(started.id)[0]
        assert inherited["inherited"] is True
        assert outline(inherited)[-3:] == [
            ("process", "calls", "s,g2,o2"), ("footer", "configuration", "g1"), ("footer", "next-step", "o1"),
        ]
        assert ("body", "widget", "<p>图</p>") in outline(inherited)
    finally:
        await env.close()


# ---- 已确认的缺陷：交付失败时丢掉答案 ----

# 根因：``reply_body_sequences``（core/context/reply_body.py）对没有身份的内容只看「这一次成没成」（``call.completed if
# call.identity is None``），看不到后来补交成功；同时 ``footer_only`` 要求整条回复只有末尾工具，失败的交付又不算内容，
# 于是同一条里的按钮也救不回答案。卡片有身份、失败后修好仍算引出，交付物没有这条路。
# 目的：答案与交付、按钮写在同一条回复里，交付第一次写错路径。潜在缺陷：完整结论被折进过程，用户只看到一句收尾；收尾为空
# 时这条回复干脆没有最终正文。
@pytest.mark.parametrize("closing", ["", "以上。"])
@pytest.mark.parametrize("button", [False, True])
async def test_a_failed_delivery_does_not_fold_the_answer_beside_it(
    backend_env, tmp_path, monkeypatch, closing, button
) -> None:
    (tmp_path / "a.txt").write_text("x")
    beside = [offer("o", 1)] if button else []
    steps = [says("完整的结论", deliver("missing.txt", "d1"), *beside), says("", deliver("a.txt", "d2")), says(closing)]
    env = Env(tmp_path, monkeypatch, steps)
    try:
        await send_and_settle(env, "开始")
        env.check()
        [reply] = env.replies()
        assert ("body", "deliverables", "d2") in outline(reply)
        assert body_texts(reply) == [text for text in ("完整的结论", closing) if text]
        assert (final_output(env.session.id) or "").startswith("完整的结论")
    finally:
        await env.close()


class _DelegatingModel:
    """派生方委派一个带上下文的自己；副本把完整结论和一次回复内工具写在一起，被拒后只补一句。"""

    def __init__(self, beside: dict[str, Any]) -> None:
        self.beside = beside

    async def stream(self, messages, *, tools):
        inputs = [str(message.get("content")) for message in messages if message["role"] == "user"]
        called = [c["id"] for message in messages for c in message.get("tool_calls") or []]
        if any("查清侧线" in text for text in inputs):
            step = says("如上。") if "child" in called else says("侧线的完整结论", self.beside)
        elif called:
            step = says("已交代")
        else:
            args = {"context": "fork", "child_agent_id": None, "agent_name": "侧线", "message": "查清侧线"}
            step = says("", call("delegate_task", args, "d"))
        for frame in stream_frames(step[0], finish_reason=step[1]):
            yield frame

    async def close(self) -> None:
        pass


# 目的：带上下文的子 Agent 继承了派生方的工具定义，用户界面类工具在它那里一定被拒；写在同一条回复里的结论仍要交给上级。
# 潜在缺陷：同上一条的根因——上级收到的汇报只剩「如上。」，而且没有任何报错。按钮被拒时不受影响，作为对照。
@pytest.mark.parametrize(
    "beside",
    [
        pytest.param(offer("child"), id="button"),
        pytest.param(deliver("a.txt", "child"), id="delivery"),
    ],
)
async def test_a_forked_agent_reports_the_answer_beside_a_refused_tool(
    backend_env, tmp_path: Path, monkeypatch, beside
) -> None:
    (tmp_path / "a.txt").write_text("x")
    env = Env(tmp_path, monkeypatch, [])
    env.model = _DelegatingModel(beside)  # type: ignore[assignment]
    try:
        env.send("开始")
        await wait_until(lambda: depends.get_session_crud().list_by_deriver(env.session.id))
        [child] = depends.get_session_crud().list_by_deriver(env.session.id)
        await env.until("completed", child.id)
        await settle(env)
        refused = [p for reply in env.replies(child.id) for p in reply["parts"] if p.get("toolCallId") == "child"]
        assert [part["status"] for part in refused] == ["failed"]
        assert final_output(child.id) == "侧线的完整结论\n\n如上。"
    finally:
        await env.close()
