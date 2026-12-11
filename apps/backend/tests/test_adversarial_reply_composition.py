"""对抗用例：在真实链路上找编排清单（``composition``）会过期、重复发、刷新后不一致，或把话归错地方的情形。

只替换模型流与宿主（试渲染）。``Watch`` 在每条事件之后把全部回复重新推导一遍与清单比对：``refresh_compositions`` 只重算
它认为可能变化的回复，漏掉的触发条件会在下一次恰好重算时被掩盖，只比最终快照看不出来。
"""

from __future__ import annotations

import asyncio
import base64
import io
import random
from concurrent.futures import Future
from pathlib import Path
from typing import Any

import pytest
from PIL import Image

from app.assistant_transport.projection.reply_composition import compose_reply, is_settled
from app.assistant_transport.service import conversation_state_service
from app.assistant_transport.service.assistant_transport_service import AssistantTransportService
from app.service import depends
from app.session_runtime.session_runtime_space_registry import session_runtime_spaces as spaces
from tests.live_cold_support import GatedCommands, LiveColdEnv, tool_call
from tests.model_config_fixtures import create_model_config
from tests.model_fixtures import stream_frames


def _png() -> str:
    buffer = io.BytesIO()
    Image.new("RGB", (40, 20), "white").save(buffer, "PNG")
    return "data:image/png;base64," + base64.b64encode(buffer.getvalue()).decode()


class Host:
    """宿主替身：代码里含 ``BAD`` 的卡片画不出来，含 ``WAIT`` 的一直不答复，其余画得出来。"""

    def __init__(self) -> None:
        self.rendered: list[str] = []

    def submit_tool(self, name: str, params: dict[str, Any], meta: dict[str, Any]) -> Future[Any]:
        code = params["arguments"]["widget_code"]
        self.rendered.append(code)
        future: Future[Any] = Future()
        if "WAIT" not in code:
            bad = "BAD" in code
            errors = [{"kind": "error", "message": "boom", "line": 1}] if bad else []
            future.set_result(
                {"ok": not bad, "blank": False, "errors": errors, "width": 720, "height": 90, "image": _png()}
            )
        return future


class Watch:
    """包住投影入口：记下过期的清单与每条事件发出的变更。"""

    def __init__(self, monkeypatch: pytest.MonkeyPatch) -> None:
        self.stale: list[str] = []
        self.sent: list[tuple[str, list[tuple[Any, ...]]]] = []
        project = conversation_state_service.project_event

        def watched(event, state, placements):
            applied = project(event, state, placements)
            self.sent.append((type(event).__name__, [mutation.path for mutation in applied]))
            for index, message in enumerate(state["messages"]):
                if message["composition"] is None:
                    continue
                fresh = compose_reply(message, settled=is_settled(state, index), placements=placements)
                if fresh != message["composition"]:
                    self.stale.append(f"{type(event).__name__} -> {message['id']}")
            return applied

        monkeypatch.setattr(conversation_state_service, "project_event", watched)


class Env(LiveColdEnv):
    def __init__(self, tmp_path: Path, monkeypatch: pytest.MonkeyPatch, steps, *, vision: bool = False) -> None:
        self.host = Host()
        self.watch = Watch(monkeypatch)
        super().__init__(tmp_path, monkeypatch, steps)
        monkeypatch.setattr(depends, "get_host_link", lambda: self.host)
        if vision:
            self.model_config = create_model_config(
                name="vision", base_url="http://127.0.0.1", api_key="test", model_name="vision",
                context_window_k=96, effort_levels=("low",), supports_image=True,
            )

    def check(self) -> None:
        """刷新后完全一样，且途中没有一刻是过期的。"""
        self.assert_parity()
        assert self.watch.stale == []

    def replies(self, session_id: int | None = None) -> list[dict[str, Any]]:
        state = self.cold(session_id) if session_id else self.live()
        return [message for message in state["messages"] if message["role"] == "assistant"]


def call(name: str, args: dict[str, Any], call_id: str, index: int = 0) -> dict[str, Any]:
    return tool_call(call_id, name, args, index)


def says(text: str, *calls: dict[str, Any]) -> tuple[list[dict[str, Any]], str]:
    """一条模型回复：先说话，再调用。"""
    deltas: list[dict[str, Any]] = [{"content": text}] if text else []
    for item in calls:
        deltas.append({"tool_calls": [item]})
    return deltas, "tool_calls" if calls else "stop"


def show(code: str, call_id: str, title: str = "流程", index: int = 0) -> dict[str, Any]:
    return call("show_widget", {"title": title, "widget_code": code}, call_id, index)


def edit(old: str, new: str, call_id: str, title: str = "流程", index: int = 0) -> dict[str, Any]:
    edits = [{"old_string": old, "new_string": new}]
    return call("edit_widget", {"title": title, "edits": edits}, call_id, index)


def offer(call_id: str, index: int = 0) -> dict[str, Any]:
    return call("offer_next_step", {"ask": "继续吗？", "replies": ["继续"], "recap": "做完了"}, call_id, index)


def deliver(target: str, call_id: str, index: int = 0) -> dict[str, Any]:
    return call("present_deliverables", {"items": [{"target": target}]}, call_id, index)


def read(path: str, call_id: str, index: int = 0) -> dict[str, Any]:
    return call("read_file", {"path": path}, call_id, index)


def outline(reply: dict[str, Any]) -> list[tuple[str, str, str]]:
    """编排清单写成 (区域, 种类, 内容)：正文写原文，卡片写代码，其余写调用 id。"""
    described = []
    for section in reply["composition"]["sections"]:
        parts = [reply["parts"][index] for index in section["parts"]]
        if section["kind"] == "widget":
            content = parts[0]["widget"]["code"]
        else:
            content = ",".join(part.get("text") or part.get("toolCallId", "") for part in parts)
        described.append((section["zone"], section["kind"], content))
    return described


def body_texts(reply: dict[str, Any]) -> list[str]:
    return [content for zone, kind, content in outline(reply) if (zone, kind) == ("body", "text")]


async def wait_until(condition) -> None:
    async with asyncio.timeout(8):
        while not condition():  # noqa: ASYNC110 - 宿主替身与闸门命令没有可等的事件
            await asyncio.sleep(0.02)


async def settle(env: Env, session_id: int | None = None) -> str:
    """等会话真正静下来，返回 Run 状态。结束前一刻才到的来信会接着开出新 Run，所以要连续几次看到同一个样子。"""
    target = session_id or env.session.id
    seen: list[tuple[int, int]] = []
    async with asyncio.timeout(8):
        while True:
            run = await env.parked(session_id)
            seen.append((run.id, len(depends.get_session_message_queue().pending_nowait(target))))
            if seen[-4:] == [seen[-1]] * 4:
                return run.status
            await asyncio.sleep(0.03)


async def send_and_settle(env: Env, text: str, session_id: int | None = None) -> str:
    """给静下来的会话发一条输入，等它开出的 Run 结束。"""
    sessions = depends.get_session_service()
    target = session_id or env.session.id
    before = sessions.require_current_run(target)
    env.send(text, session_id=session_id)
    await wait_until(
        lambda: (run := sessions.require_current_run(target)) is not None
        and (before is None or run.id != before.id)
    )
    return await settle(env, session_id)


_FOOTER = ["changes", "configuration", "proposals", "sign-ins", "next-step"]


class _Script:
    """随机的一段对话：卡片成功、失败、改好改坏，交付、按钮、改文件、提议、未知工具与坏参数混在一起。"""

    def __init__(self, seed: int) -> None:
        self.rng = random.Random(seed)  # noqa: S311 - 只为可复现地拼剧本
        self.calls = 0

    def steps(self, count: int) -> list[Any]:
        texts = ["", "\n\n", "  ", "说话", "说话", "说话"]
        steps: list[Any] = [
            says(self.rng.choice(texts), *[self._call(i) for i in range(self.rng.choice([1, 1, 2, 3]))])
            for _ in range(count)
        ]
        endings: list[list[Any]] = [
            [says("最终")],
            [says("最终")],
            [RuntimeError("boom")],
            [([{"content": "半截"}], None), says("完整")],
            [([{"content": "  "}], "stop")],
        ]
        return steps + self.rng.choice(endings)

    def _call(self, index: int) -> dict[str, Any]:
        self.calls += 1
        call_id, title = f"c{self.calls}", self.rng.choice(["甲", "乙"])
        proposal = {
            "title": "另开", "message": "去做", "background": "背景",
            "context": "fresh", "initiation": "own_initiative",
        }
        choices = [
            show("<p>ok x</p>", call_id, title, index),
            show("<p>BAD x</p>", call_id, title, index),
            edit("x", "y x", call_id, title, index),
            edit("BAD", "ok", call_id, title, index),
            edit("ok", "BAD", call_id, title, index),
            deliver(self.rng.choice(["a.txt", "b.txt", "missing.txt"]), call_id, index),
            offer(call_id, index),
            read("a.txt", call_id, index),
            call("no_such_tool", {}, call_id, index),
            call("show_widget", {"title": " "}, call_id, index),
            call("write_file", {"path": f"new{self.calls}.txt", "content": "1"}, call_id, index),
            call("start_session", proposal, call_id, index),
            call("execute_terminal", {"command": "echo hi"}, call_id, index),
        ]
        return self.rng.choice(choices)


def _arriving(env_box: list[Env], step: Any, kind: str) -> Any:
    """这次模型请求途中到达一条用户插话或 Agent 来信。"""

    async def frames():
        env = env_box[0]
        env.send("插话") if kind == "user" else env.send_agent("来信")
        await asyncio.sleep(0.05)
        if isinstance(step, Exception):
            raise step
        for frame in stream_frames(step[0], finish_reason=step[1]):
            yield frame

    return frames


@pytest.mark.parametrize("seed", range(12))
async def test_random_conversations_are_never_stale_and_survive_a_refresh(
    backend_env, tmp_path, monkeypatch, seed
) -> None:
    script = _Script(seed)
    for name in ("a.txt", "b.txt"):
        (tmp_path / name).write_text("x")
    GatedCommands(monkeypatch, "echo hi").release()
    steps, box = script.steps(5), []
    for kind in ("user", "agent"):
        index = script.rng.randrange(len(steps))
        if not callable(steps[index]):
            steps[index] = _arriving(box, steps[index], kind)
    env = Env(tmp_path, monkeypatch, steps + script.steps(2), vision=seed % 2 == 0)
    box.append(env)
    try:
        status = await send_and_settle(env, "开始")
        env.check()
        if status == "failed":
            await spaces.get(env.session.id).actor.resume()
            await settle(env)
        else:
            await send_and_settle(env, "再来")
        env.check()
        for reply in env.replies():
            footer = [kind for zone, kind, _ in outline(reply) if zone == "footer"]
            assert footer == sorted(footer, key=_FOOTER.index)
    finally:
        await env.close()


@pytest.mark.parametrize("where", ["rendering", "streaming"])
async def test_a_stopped_reply_folds_its_text_and_resuming_brings_back_the_body(
    backend_env, tmp_path, monkeypatch, where
) -> None:
    """停在试渲染途中、停在正文说到一半：停下后没有正文；恢复后正文重新选定，中断的草稿不算。"""
    streaming = asyncio.Event()

    async def half_spoken():
        for frame in stream_frames([{"content": "说到一半"}]):
            yield frame
            streaming.set()
            await asyncio.sleep(30)

    second = says("", show("<p>WAIT</p>", "c2", "另一张")) if where == "rendering" else half_spoken
    steps = [says("引出", show("<p>旧</p>", "c1")), second, says("修一下", edit("旧", "新", "c3")), says("结论")]
    env = Env(tmp_path, monkeypatch, steps)
    try:
        env.send()
        await wait_until(lambda: len(env.host.rendered) == 2 if where == "rendering" else streaming.is_set())
        await AssistantTransportService().cancel(env.session.id)
        await env.until("cancelled")
        env.check()
        [reply] = env.replies()
        assert body_texts(reply) == []
        assert ("body", "widget", "<p>旧</p>") in outline(reply)

        await spaces.get(env.session.id).actor.resume()
        await env.until("completed")
        env.check()
        [reply] = env.replies()
        assert body_texts(reply) == ["引出", "结论"]
        # 修好的一版画在原来的位置：引出它的话之后。
        assert outline(reply)[:2] == [("body", "text", "引出"), ("body", "widget", "<p>新</p>")]
    finally:
        await env.close()


async def test_waiting_for_the_user_hides_the_footer_until_the_reply_is_left(
    backend_env, tmp_path, monkeypatch
) -> None:
    """挂起时全部话可见、末尾还不出现；用户插话离开这条回复时补上。离开的那条靠 ``previous_turn`` 才会重算。"""
    steps = [
        says("写文件", call("write_file", {"path": "n.txt", "content": "1"}, "c1")),
        says("给个按钮", offer("c2")),
        says("先问你", call("probe_hitl", {}, "c3")),
        says("新要求的图", show("<p>图</p>", "c4")),
        says("好了"),
    ]
    env = Env(tmp_path, monkeypatch, steps)
    try:
        env.send()
        assert (await env.parked()).status == "suspended"
        env.check()
        [waiting] = env.replies()
        assert body_texts(waiting) == ["写文件", "给个按钮", "先问你"]
        assert not [zone for zone, _, _ in outline(waiting) if zone == "footer"]

        env.send("换个方向")
        await env.until("completed")
        env.check()
        left, latest = env.replies()
        assert outline(left)[-2:] == [("footer", "changes", "c1"), ("footer", "next-step", "c2")]
        assert body_texts(left) == ["写文件", "给个按钮", "先问你"]
        assert body_texts(latest) == ["新要求的图", "好了"]
    finally:
        await env.close()


async def test_a_background_command_settling_later_keeps_the_layout(backend_env, tmp_path, monkeypatch) -> None:
    """命令转到后台、Run 等它、结论唤醒同一回合：占位与结算两次状态变化都不让清单过期。"""
    commands = GatedCommands(monkeypatch, "A")
    command = call("execute_terminal", {"command": "A"}, "c2", 1)
    steps = [
        says("先画", show("<p>1</p>", "c1"), command),
        says("", call("wait_messages", {}, "c3")),
        says("按结果改", edit("1", "2", "c4")),
        says("跑完了"),
    ]
    env = Env(tmp_path, monkeypatch, steps)
    try:
        env.send()
        await wait_until(lambda: commands.started == ["A"])
        AssistantTransportService().background_tool_call(env.session.id, "c2")
        assert (await env.parked()).status == "suspended"
        env.check()
        commands.release()
        await env.until("completed")
        env.check()
        [reply] = env.replies()
        assert body_texts(reply) == ["先画", "跑完了"]
        assert outline(reply)[1] == ("body", "widget", "<p>2</p>")
    finally:
        commands.release()
        await env.close()


async def test_running_out_of_steps_leaves_no_body_until_resumed(backend_env, tmp_path, monkeypatch) -> None:
    from app.core.workflow.execution_state.react_execution_state import ReactExecutionState

    original = ReactExecutionState.for_new_drive
    monkeypatch.setattr(ReactExecutionState, "for_new_drive", lambda self, _: original(self, 2))
    steps = [
        says("引出", show("<p>1</p>", "c1")),
        says("修一下", edit("1", "2", "c2")),
        says("答案", offer("c3")),
        says("收尾"),
    ]
    env = Env(tmp_path, monkeypatch, steps)
    try:
        env.send()
        assert (await env.until("failed")).end_reason == "max_steps_reached"
        env.check()
        assert body_texts(env.replies()[0]) == []
        await spaces.get(env.session.id).actor.resume()
        await env.until("completed")
        env.check()
        assert body_texts(env.replies()[0]) == ["引出", "答案", "收尾"]
    finally:
        await env.close()


async def test_streaming_sends_the_layout_once_per_paragraph(backend_env, tmp_path, monkeypatch) -> None:
    """逐字输出时清单只在新的一段出现时发一次；段首的空白不提前发、也不漏发。"""
    words = [{"content": "字"}] * 30
    steps = [
        ([*words, {"tool_calls": [show("<p>1</p>", "c1")]}], "tool_calls"),
        ([{"content": "\n"}, {"content": " "}, *words], "stop"),
    ]
    env = Env(tmp_path, monkeypatch, steps)
    try:
        env.send()
        await env.until("completed")
        env.check()
        layouts = [
            name for name, paths in env.watch.sent for path in paths if path[2:] == ("composition", "sections")
        ]
        # 两段正文、调用出现、卡片画好；落定时正文不变，不再发。
        assert layouts == [
            "AssistantTextDeltaEvent", "ToolCallCreatedEvent", "ToolCallStatusChangedEvent", "AssistantTextDeltaEvent",
        ]
    finally:
        await env.close()


async def test_text_between_two_widgets_in_one_response_stays_between_them(
    backend_env, tmp_path, monkeypatch
) -> None:
    deltas = [
        {"content": "图一说明"},
        {"tool_calls": [show("<p>1</p>", "c1", "一", 0)]},
        {"content": "图二说明"},
        {"tool_calls": [show("<p>2</p>", "c2", "二", 1)]},
    ]
    env = Env(tmp_path, monkeypatch, [(deltas, "tool_calls"), says("完")])
    try:
        env.send()
        await env.until("completed")
        [reply] = env.replies()
        assert [content for _, _, content in outline(reply)] == ["图一说明", "<p>1</p>", "图二说明", "<p>2</p>", "完"]
        env.check()
    finally:
        await env.close()


async def test_talk_about_rewriting_a_widget_is_process(backend_env, tmp_path, monkeypatch) -> None:
    """``edit_widget`` 的说明自己要求大改时用 ``show_widget`` 同名重写，重写时说的话同样是修卡片的过程。"""
    steps = [
        says("流程如下", show("<p>挤在一起</p>", "c1")),
        says("文字重叠了，整张重写", show("<p>重排</p>", "c2")),
        says("图里三步分别是……"),
    ]
    env = Env(tmp_path, monkeypatch, steps)
    try:
        env.send()
        await env.until("completed")
        env.check()
        [reply] = env.replies()
        assert outline(reply)[1] == ("body", "widget", "<p>重排</p>")
        assert body_texts(reply) == ["流程如下", "图里三步分别是……"]
    finally:
        await env.close()


async def test_research_after_a_widget_that_never_appeared_is_process(
    backend_env, tmp_path, monkeypatch
) -> None:
    (tmp_path / "a.txt").write_text("x")
    steps = [
        says("流程如下", show("<p>BAD</p>", "c1")),
        says("没画出来，先查一下写法", read("a.txt", "c2")),
        says("", edit("BAD", "好", "c3")),
        says("图里三步分别是……"),
    ]
    env = Env(tmp_path, monkeypatch, steps)
    try:
        env.send()
        await env.until("completed")
        env.check()
        [reply] = env.replies()
        assert "没画出来，先查一下写法" not in body_texts(reply)
    finally:
        await env.close()


async def test_the_words_introducing_an_edited_older_widget_are_the_body(
    backend_env, tmp_path, monkeypatch
) -> None:
    """这条回复先放一张新的，再改上一条回复里的另一张：后者在这里第一次出现，引出它的话不能折起来。"""
    steps = [
        says("乙如下", show("<p>红</p>", "c1", "乙")), says("完"),
        says("先画甲", show("<p>甲</p>", "c2", "甲")),
        says("乙改成了蓝色", edit("红", "蓝", "c3", "乙")),
        says("两张都好了"),
    ]
    env = Env(tmp_path, monkeypatch, steps)
    try:
        await send_and_settle(env, "画乙")
        await send_and_settle(env, "画一张甲，再把乙改成蓝色")
        env.check()
        latest = env.replies()[-1]
        assert ("body", "widget", "<p>蓝</p>") in outline(latest)
        assert body_texts(latest) == ["先画甲", "乙改成了蓝色", "两张都好了"]
    finally:
        await env.close()


async def test_redrawing_after_an_edit_in_the_same_reply_is_process(backend_env, tmp_path, monkeypatch) -> None:
    steps = [
        says("", show("<p>红</p>", "c1")), says("完"),
        says("按你说的改成蓝色", edit("红", "蓝", "c2")),
        says("文字挤住了，整张重画", show("<p>蓝，重排</p>", "c3")),
        says("现在每步一行"),
    ]
    env = Env(tmp_path, monkeypatch, steps)
    try:
        await send_and_settle(env, "画")
        await send_and_settle(env, "改成蓝色")
        env.check()
        assert body_texts(env.replies()[-1]) == ["按你说的改成蓝色", "现在每步一行"]
    finally:
        await env.close()
