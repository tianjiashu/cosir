"""实时投影与冷重建必须得到同一份快照：刷新页面不能改变用户看到的事实。"""

import asyncio
import json

import httpx
import openai
import pytest

from app.assistant_transport.service.assistant_transport_service import AssistantTransportService
from app.core.context.runtime_message_context_manager import RuntimeMessageContextManager
from app.core.llm_provider.base.model_response import ModelResponse
from app.core.llm_provider.base.model_stream_frame import ModelStreamFrame
from app.core.workflow.message_queue.session_message import NoticeBody, SessionMessage
from app.core.workflow.run_failure import run_failure_message
from app.service import depends
from app.session_runtime.session_runtime_space_registry import session_runtime_spaces as spaces
from tests.live_cold_support import LiveColdEnv, tool_call, tool_parts
from tests.model_fixtures import stream_frames

_READ = {"path": "a.txt"}
# 准入拒绝的来源与投影无关：用派生规则禁掉 read_file，代表任一 Session 级禁用。
_BAN_READ = frozenset({"read_file"})

_SCENARIOS = {
    "plain": ([([{"content": "hello "}, {"content": "world"}], "stop")], None),
    "length": ([([{"content": "cut"}], "length")], None),
    # 厂商给了不认识的完成原因：完成，但不算最终回复。
    "unknown_finish": ([([{"content": "cut"}], "provider_custom")], None),
    # 厂商拒绝作答：Run 失败，已展示的正文与预览过的调用留作展示。
    "refused": ([([{"content": "不能"}], "content_filter")], None),
    "refused_with_call": (
        [
            (
                [{"content": "半截"}, {"tool_calls": [tool_call("c1", "read_file", _READ)]}],
                "content_filter",
            )
        ],
        None,
    ),
    "empty": ([([{"content": ""}], "stop")], None),
    "tool_then_final": (
        [
            ([{"content": "进展"}, {"tool_calls": [tool_call("c1", "read_file", _READ)]}], "tool_calls"),
            ([{"content": "结论"}], "stop"),
        ],
        None,
    ),
    # 正文与调用交错：先后记在回复行上（``call_offsets``），刷新后不挪位。
    "text_between_calls": (
        [
            (
                [
                    {"content": "先看一"},
                    {"tool_calls": [tool_call("c1", "read_file", _READ, index=0)]},
                    {"content": "再看二"},
                    {"tool_calls": [tool_call("c2", "read_file", _READ, index=1)]},
                    {"content": "都在查"},
                ],
                "tool_calls",
            ),
            ([{"content": "结论"}], "stop"),
        ],
        None,
    ),
    "invalid_json_args": (
        [
            ([{"tool_calls": [tool_call("c1", "read_file", '{"path":')]}], "tool_calls"),
            ([{"content": "结论"}], "stop"),
        ],
        None,
    ),
    "bad_business_args": (
        [
            ([{"tool_calls": [tool_call("c1", "read_file", {"nope": 1})]}], "tool_calls"),
            ([{"content": "结论"}], "stop"),
        ],
        None,
    ),
    "disabled_tool": (
        [
            ([{"tool_calls": [tool_call("c1", "read_file", _READ)]}], "tool_calls"),
            ([{"content": "结论"}], "stop"),
        ],
        _BAN_READ,
    ),
    "continuation": ([([{"content": "半截"}], None), ([{"content": "完整"}], "stop")], None),
    "stream_failure": (
        [
            (
                [{"content": "半截"}, {"tool_calls": [tool_call("c1", "read_file", _READ)]}],
                None,
                RuntimeError("boom"),
            )
        ],
        None,
    ),
    "model_error": ([RuntimeError("boom")], None),
}


async def test_a_deliverable_card_is_the_same_live_and_after_rebuild(backend_env, tmp_path, monkeypatch):
    """交付记录经观察 → 事件 → 结算 → part 投影，实时与冷重建得到同一张卡。"""
    (tmp_path / "a.txt").write_text("x")
    present = {"items": [{"target": "a.txt", "caption": "结果"}]}
    steps = [
        ([{"tool_calls": [tool_call("c1", "present_deliverables", present)]}], "tool_calls"),
        ([{"content": "完成"}], "stop"),
    ]
    env = LiveColdEnv(tmp_path, monkeypatch, steps)
    try:
        env.send()
        await env.parked()
        env.assert_parity()
        [part] = tool_parts(env.live())
        assert part["status"] == "completed"
        assert [item["workspacePath"] for item in part["deliverables"]] == ["a.txt"]
    finally:
        await env.close()


async def test_session_outputs_list_is_the_same_live_and_after_rebuild(backend_env, tmp_path, monkeypatch):
    """顶层交付清单随带记录的事件重算：同一文件再交付一次只留一条、排到最前，实时与冷重建一致。"""
    for name in ("a.txt", "b.txt"):
        (tmp_path / name).write_text(name)
    first = {"items": [{"target": "a.txt"}]}
    second = {"items": [{"target": "b.txt"}, {"target": "a.txt"}]}
    steps = [
        ([{"tool_calls": [tool_call("c1", "present_deliverables", first)]}], "tool_calls"),
        ([{"tool_calls": [tool_call("c2", "present_deliverables", second)]}], "tool_calls"),
        ([{"content": "完成"}], "stop"),
    ]
    env = LiveColdEnv(tmp_path, monkeypatch, steps)
    try:
        env.send()
        await env.parked()
        env.assert_parity()
        assert [item["workspacePath"] for item in env.live()["outputs"]] == ["a.txt", "b.txt"]
    finally:
        await env.close()


@pytest.mark.parametrize("name", list(_SCENARIOS))
async def test_run_outcomes_agree(backend_env, tmp_path, monkeypatch, name):
    steps, banned = _SCENARIOS[name]
    if banned is not None:
        monkeypatch.setattr(
            "app.core.workflow.execution_state.runtime_context.banned_session_tools",
            lambda *_: banned,
        )
    (tmp_path / "a.txt").write_text("x")
    env = LiveColdEnv(tmp_path, monkeypatch, steps)
    try:
        env.send()
        await env.parked()
        env.assert_parity()
    finally:
        await env.close()


async def test_a_failure_during_a_tool_batch_settles_its_calls(backend_env, tmp_path, monkeypatch):
    """工具批次被异常打断：没有结果的调用落占位并投影，不靠刷新才看到结局。"""
    from app.core.workflow.nodes import tools_node

    def explode(*_args, **_kwargs):
        raise RuntimeError("batch failed")

    monkeypatch.setattr(tools_node, "_execute_call", explode)
    (tmp_path / "a.txt").write_text("x")
    env = LiveColdEnv(
        tmp_path,
        monkeypatch,
        [([{"tool_calls": [tool_call("c1", "read_file", _READ)]}], "tool_calls")],
    )
    try:
        env.send()
        await env.until("failed")
        [part] = tool_parts(env.live())
        assert part["status"] == "cancelled"
        env.assert_parity()
    finally:
        await env.close()


async def test_a_failure_before_the_response_is_committed_settles_its_calls(
    backend_env, tmp_path, monkeypatch
):
    """流已结束、响应还是草稿时失败：调用不在上下文里，Run 的失败收尾看不到，要在节点里写成事实。"""
    save = RuntimeMessageContextManager.save_model_response

    def explode_on_commit(self, response, *, context_window, include_in_context):
        if include_in_context:
            raise RuntimeError("commit broken")
        return save(self, response, context_window=context_window, include_in_context=False)

    monkeypatch.setattr(RuntimeMessageContextManager, "save_model_response", explode_on_commit)
    (tmp_path / "a.txt").write_text("x")
    env = LiveColdEnv(
        tmp_path,
        monkeypatch,
        [([{"tool_calls": [tool_call("c1", "read_file", _READ)]}], "tool_calls")],
    )
    try:
        env.send()
        await env.until("failed")
        [part] = tool_parts(env.live())
        assert part["status"] == "cancelled"
        env.assert_parity()
    finally:
        await env.close()


def _context_rows(session_id: int) -> list:
    """这个 Session 留库的全部行，含不进模型上下文的草稿与中断输出。"""
    return depends.get_session_context_crud().get(session_id, include_in_context=False)


async def _context_full():
    """上下文装不下：OpenAI 协议实现以 HTTP 错误报告它，流里给出这个结束原因的是别的协议。"""
    yield ModelStreamFrame(
        response=ModelResponse(
            message={"role": "assistant", "content": "装不下"},
            stop="context_full",
            stop_reason="model_context_window_exceeded",
        ),
        text_delta="装不下",
    )


async def _refusal_with_reason():
    yield ModelStreamFrame(
        response=ModelResponse(
            message={"role": "assistant", "content": "抱歉"},
            stop="refusal",
            stop_reason="refusal",
            stop_detail="厂商给的拒绝理由",
        ),
        text_delta="抱歉",
    )


@pytest.mark.parametrize(
    ("step", "failure_code", "message"),
    [
        (
            ([{"content": "抱歉"}], "content_filter"),
            "model_content_blocked",
            run_failure_message("model_content_blocked"),
        ),
        # 厂商说明了拒绝理由时，原话附在受控文案之后：既说清是哪类问题，又给出具体原因。
        (
            _refusal_with_reason,
            "model_content_blocked",
            f"{run_failure_message('model_content_blocked')}（厂商给的拒绝理由）",
        ),
        (
            _context_full,
            "model_context_window_exceeded",
            run_failure_message("model_context_window_exceeded"),
        ),
    ],
    ids=["refusal", "refusal-with-reason", "context-full"],
)
async def test_an_unusable_response_fails_the_run_and_stays_out_of_context(
    backend_env, tmp_path, monkeypatch, step, failure_code, message
):
    """模型拒绝作答或上下文装不下：Run 以对应的模型错误失败，这条响应只留库供展示、不进模型上下文。"""
    env = LiveColdEnv(tmp_path, monkeypatch, [step])
    try:
        env.send()
        run = await env.until("failed")
        assert run.end_reason == failure_code
        assert run.error == {"code": failure_code, "message": message}
        assert run.final_output == run_failure_message(failure_code)
        # 只请求了一次：不可用的响应不重试。
        assert len(env.model.requests) == 1
        [response] = [r for r in _context_rows(env.session.id) if r.message["role"] == "assistant"]
        assert response.include_in_context is False
        assert response.metadata.stop in {"refusal", "context_full"}
        env.assert_parity()
        # 展示保留已经出来的正文，但它不是最终回复。
        [reply] = [m for m in env.live()["messages"] if m["role"] == "assistant"]
        assert [part["text"] for part in reply["parts"] if part["type"] == "text"]
        assert not any(part.get("finalReply") for part in reply["parts"])
    finally:
        await env.close()


def _status_error(status_code: int, *, code: str | None = None) -> openai.APIStatusError:
    response = httpx.Response(status_code, request=httpx.Request("POST", "http://model.test"))
    return openai.APIStatusError(
        "rejected", response=response, body={"message": "厂商的原话", "code": code}
    )


@pytest.mark.parametrize(
    ("error", "failure_code"),
    [
        (_status_error(401), "model_auth_failed"),
        (_status_error(429), "model_rate_limited"),
        (_status_error(429, code="insufficient_quota"), "model_insufficient_quota"),
        (_status_error(400, code="context_length_exceeded"), "model_context_window_exceeded"),
        (_status_error(503), "model_service_error"),
        (json.JSONDecodeError("not json", "<html>", 0), "model_invalid_response"),
        # 不是模型调用的异常不归到模型错误。
        (RuntimeError("boom"), "workflow_graph_failed"),
    ],
)
async def test_a_model_request_failure_settles_the_run_with_its_error_kind(
    backend_env, tmp_path, monkeypatch, error, failure_code
):
    """模型请求抛出的 SDK 异常按状态码与错误码归类成 Run 的失败 code，厂商的原话附在受控文案之后。"""
    env = LiveColdEnv(tmp_path, monkeypatch, [error])
    try:
        env.send()
        run = await env.until("failed")
        assert run.end_reason == failure_code
        controlled = run_failure_message(failure_code)
        assert run.error == {
            "code": failure_code,
            "message": f"{controlled}（厂商的原话）"
            if isinstance(error, openai.APIStatusError)
            else controlled,
        }
        assert run.final_output == run_failure_message(failure_code)
        env.assert_parity()
    finally:
        await env.close()


async def test_a_stream_without_any_frame_fails_the_run_as_an_invalid_response(
    backend_env, tmp_path, monkeypatch
):
    """端点答了但流里什么都没有（如地址打到返回 HTML 的站点）：Run 以无法识别的响应失败。"""

    async def empty():
        return
        yield

    env = LiveColdEnv(tmp_path, monkeypatch, [empty])
    try:
        env.send()
        run = await env.until("failed")
        assert run.end_reason == "model_invalid_response"
        assert [r for r in _context_rows(env.session.id) if r.message["role"] == "assistant"] == []
        env.assert_parity()
    finally:
        await env.close()


async def test_completed_run_records_normalized_stop_and_last_request_usage(
    backend_env, tmp_path, monkeypatch
):
    """Run 完成时 end_reason 记归一后的结束原因；上下文占用取最后一次请求，写缓存一路进快照。"""

    def answer(usage):
        async def frames():
            for frame in stream_frames([{"content": "结论"}], usage=usage):
                yield frame

        return frames

    (tmp_path / "a.txt").write_text("x")
    first = {
        "prompt_tokens": 100,
        "completion_tokens": 5,
        "total_tokens": 105,
        "prompt_tokens_details": {"cached_tokens": 0, "cache_write_tokens": 90},
    }
    last = {
        "prompt_tokens": 120,
        "completion_tokens": 7,
        "prompt_tokens_details": {"cached_tokens": 90, "cache_write_tokens": 20},
        "completion_tokens_details": {"reasoning_tokens": 3},
    }

    async def tool_step():
        deltas = [{"tool_calls": [tool_call("c1", "read_file", _READ)]}]
        for frame in stream_frames(deltas, finish_reason="tool_calls", usage=first):
            yield frame

    env = LiveColdEnv(tmp_path, monkeypatch, [tool_step, answer(last)])
    try:
        env.send()
        run = await env.until("completed")
        assert run.end_reason == "end"
        expected = {
            "input_tokens": 120,
            "output_tokens": 7,
            "total_tokens": 127,
            "cache_hit_tokens": 90,
            "cache_write_tokens": 20,
            "cache_miss_tokens": 30,
            "reasoning_tokens": 3,
        }
        assert env.live()["contextUsage"]["usage"] == expected
        final = _context_rows(env.session.id)[-1]
        assert (final.metadata.stop, final.metadata.finish_reason) == ("end", "stop")
        assert final.metadata.usage.model_dump() == expected
        env.assert_parity()
    finally:
        await env.close()


async def test_an_agent_message_on_the_way_stays_in_the_reply(backend_env, tmp_path, monkeypatch):
    """途中来信是当前回复的一段：不开新回合，刷新后位置也不变。"""
    (tmp_path / "a.txt").write_text("x")

    async def first_response():
        env.send_agent("上级追加")
        await asyncio.sleep(0.05)  # 让 actor 把它投进 mailbox，下一次模型请求前才会并入
        tool = tool_call("c1", "read_file", _READ)
        deltas = [{"content": "进展"}, {"tool_calls": [tool]}]
        for frame in stream_frames(deltas, finish_reason="tool_calls"):
            yield frame

    env = LiveColdEnv(tmp_path, monkeypatch, [first_response, ([{"content": "结论"}], "stop")])
    try:
        env.send()
        await env.until("completed")
        user, reply = env.live()["messages"]
        assert user["role"] == "user"
        assert [part["type"] for part in reply["parts"]] == [
            "text",
            "tool-call",
            "agent-message",
            "text",
        ]
        env.assert_parity()
    finally:
        await env.close()


async def test_a_run_opened_by_an_agent_message_starts_its_reply_and_a_later_input_opens_the_next_turn(
    backend_env, tmp_path, monkeypatch
):
    """来信开出的 Run：来信是这一回合回复的第一段、没有 user 消息；之后用户插话照常开下一回合，刷新后一致。"""

    async def first_response():
        env.send("插话")
        await asyncio.sleep(0.05)  # 让 actor 把它投进 mailbox，下一次模型请求前才会并入
        tool = tool_call("c1", "read_file", _READ)
        for frame in stream_frames([{"content": "收到"}, {"tool_calls": [tool]}], finish_reason="tool_calls"):
            yield frame

    (tmp_path / "a.txt").write_text("x")
    env = LiveColdEnv(tmp_path, monkeypatch, [first_response, ([{"content": "好的"}], "stop")])
    try:
        env.send_agent("汇报")
        await env.until("completed")
        first, user, second = env.live()["messages"]
        assert (first["role"], first["turn"]) == ("assistant", 1)
        assert [part["type"] for part in first["parts"]] == ["agent-message", "text", "tool-call"]
        assert (user["role"], user["turn"], second["turn"]) == ("user", 2, 2)
        env.assert_parity()
    finally:
        await env.close()


async def test_a_queued_notice_reaches_the_model_right_before_the_input_that_starts_the_run(
    backend_env, tmp_path, monkeypatch
):
    """分叉交接靠这条顺序：通知不开 Run，随任务说明开出的 Run 写在它前面，界面看不到。"""
    env = LiveColdEnv(tmp_path, monkeypatch, [([{"content": "结论"}], "stop")])
    try:
        notice = NoticeBody(content="交接通知", notice_kind="fork_handover")
        spaces.enqueue(env.session.id, SessionMessage.of(notice))
        await asyncio.sleep(0.05)  # 通知单独到达时 actor 不开 Run
        assert env.model.requests == []
        env.send_agent("任务说明")
        await env.until("completed")
        handover, assignment = env.model.requests[0][-2:]
        assert "交接通知" in handover["content"] and "<system_notice" in handover["content"]
        assert "任务说明" in assignment["content"]
        assert "交接通知" not in str(env.live()["messages"])
        env.assert_parity()
    finally:
        await env.close()


async def test_a_cancelled_run_ends_its_pending_decision(backend_env, tmp_path, monkeypatch):
    """停下发起提问的 Run 也结束这次提问：实时与冷重建都不再显示「等你操作」。"""
    env = LiveColdEnv(
        tmp_path,
        monkeypatch,
        [([{"tool_calls": [tool_call("h1", "probe_hitl", {})]}], "tool_calls")],
    )
    try:
        env.send()
        await env.parked()
        await AssistantTransportService().cancel(env.session.id)
        await env.until("cancelled")
        [part] = tool_parts(env.live())
        assert (part["status"], part["awaitingUser"]) == ("cancelled", False)
        env.assert_parity()
    finally:
        await env.close()


async def test_resuming_a_failed_run_keeps_live_and_cold_in_step(backend_env, tmp_path, monkeypatch):
    """恢复清空结局、续写同一回合的回复：刷新前后都只有这一条回复，可恢复判定一致。"""
    env = LiveColdEnv(
        tmp_path, monkeypatch, [RuntimeError("boom"), ([{"content": "恢复后"}], "stop")]
    )
    try:
        env.send()
        await env.until("failed")
        assert env.live()["activity"]["resumable"] is True
        env.assert_parity()

        await spaces.get(env.session.id).actor.resume()
        await env.until("completed")
        state = env.live()
        replies = [m for m in state["messages"] if m["role"] == "assistant"]
        assert [m["outcome"]["status"] for m in replies] == ["completed"]
        assert state["activity"]["resumable"] is False
        env.assert_parity()
    finally:
        await env.close()


async def test_resuming_a_cancelled_run_keeps_live_and_cold_in_step(backend_env, tmp_path, monkeypatch):
    """取消后恢复：同一个 Run 续写同一回合，结局只落在这一条回复上，可恢复判定实时与冷重建一致。"""
    env = LiveColdEnv(
        tmp_path,
        monkeypatch,
        [
            ([{"tool_calls": [tool_call("h1", "probe_hitl", {})]}], "tool_calls"),
            ([{"content": "恢复后"}], "stop"),
        ],
    )
    try:
        env.send()
        await env.parked()
        await AssistantTransportService().cancel(env.session.id)
        await env.until("cancelled")
        assert env.live()["activity"]["resumable"] is True
        env.assert_parity()

        await spaces.get(env.session.id).actor.resume()
        await env.until("completed")
        state = env.live()
        replies = [m for m in state["messages"] if m["role"] == "assistant"]
        assert [m["outcome"]["status"] for m in replies] == ["completed"]
        assert state["activity"]["resumable"] is False
        env.assert_parity()
    finally:
        await env.close()


async def test_inputs_merged_together_each_keep_their_reply(backend_env, tmp_path, monkeypatch):
    """挂起的 Run 被两条立即发送一起唤醒：两个回合各自有回复（前一条为空），结局落在后一条上。"""
    env = LiveColdEnv(
        tmp_path,
        monkeypatch,
        [
            ([{"tool_calls": [tool_call("h1", "probe_hitl", {})]}], "tool_calls"),
            ([{"content": "结论"}], "stop"),
        ],
    )
    try:
        env.send()
        assert (await env.parked()).status == "suspended"
        env.send("一", delivery="immediate")
        env.send("二", delivery="immediate")
        await env.until("completed")
        state = env.live()
        roles = [(m["role"], bool(m["parts"]), m["outcome"] is not None) for m in state["messages"]]
        assert roles[-4:] == [
            ("user", True, False),
            ("assistant", False, False),
            ("user", True, False),
            ("assistant", True, True),
        ]
        env.assert_parity()
    finally:
        await env.close()


async def test_text_then_terminal_then_final_reply_rebuilds_to_the_same_snapshot(
    backend_env, tmp_path, monkeypatch
):
    """流式正文 → execute_terminal（带实时输出）→ 最终回复：Run 落定后整份快照与冷重建逐字段相等。

    守住四处曾经的分叉：非最终回复的正文不带 ``finalReply``、实时输出不在 part 上留游标、没有展示数据只写
    ``None``、结局耗时按 Run 记下的终态时刻算。
    """
    from tests.live_cold_support import GatedCommands

    commands = GatedCommands(monkeypatch, "echo hi")
    commands.release()
    env = LiveColdEnv(
        tmp_path,
        monkeypatch,
        [
            (
                [
                    {"content": "先跑一下"},
                    {"tool_calls": [tool_call("c1", "execute_terminal", {"command": "echo hi"})]},
                ],
                "tool_calls",
            ),
            ([{"content": "跑完了"}], "stop"),
        ],
    )
    try:
        env.send()
        run = await env.parked()
        assert run.status == "completed"
        live = env.live()
        assert [p["status"] for p in tool_parts(live)] == ["completed"]
        assert live == env.cold()
    finally:
        await env.close()


@pytest.mark.parametrize("ending", ["failed", "cancelled"])
async def test_resume_inbound_only_run_keeps_next_user_turn(
    backend_env, tmp_path, monkeypatch, ending
):
    """来信开出的 Run 尚无可见回复就结束：恢复时到达的用户输入仍应另开回合。

    只用闸门固定到达时序；回合写入、队列、恢复、实时投影与冷重建均走真实链路。
    """
    import threading

    from app.core.context.runtime_message_context_manager import RuntimeMessageContextManager
    from app.models.message_context.message_metadata.user_message_metadata import (
        UserMessageMetadata,
    )

    arrived, release = threading.Event(), threading.Event()
    original = RuntimeMessageContextManager.begin_run
    calls = 0

    def gate_resume(self, run):
        nonlocal calls
        original(self, run)
        calls += 1
        if calls == 2:
            arrived.set()
            assert release.wait(8), "恢复闸门未释放"

    monkeypatch.setattr(RuntimeMessageContextManager, "begin_run", gate_resume)
    model_started, model_release = asyncio.Event(), asyncio.Event()

    async def first_model():
        model_started.set()
        await model_release.wait()
        for frame in stream_frames([{"content": "first"}]):
            yield frame

    first_step = RuntimeError("model down") if ending == "failed" else first_model
    env = LiveColdEnv(tmp_path, monkeypatch, [first_step, ([{"content": "after"}], "stop")])
    try:
        env.send_agent("report")
        if ending == "cancelled":
            await asyncio.wait_for(model_started.wait(), 4)
            await AssistantTransportService().cancel(env.session.id)
        stopped = await env.parked()
        assert stopped.status == ending
        await spaces.get(env.session.id).actor.resume()
        assert await asyncio.to_thread(arrived.wait, 4)
        env.send("new request")
        async with asyncio.timeout(4):
            while not spaces.get(env.session.id).actor.mailbox.user_input_ids():  # noqa: ASYNC110 - 观测真实邮箱，不改投递实现
                await asyncio.sleep(0.01)
        release.set()
        completed = await env.until("completed")
        assert completed.id == stopped.id
        rows = depends.get_session_context_crud().get(env.session.id)
        turns = [
            (row.turn, row.metadata.kind)
            for row in rows
            if isinstance(row.metadata, UserMessageMetadata)
            and row.metadata.presentation is not None
        ]
        assert turns == [(1, "agent_message"), (2, "user_input")]
        assert any(message["role"] == "user" for message in env.cold()["messages"])
        env.assert_parity()
    finally:
        release.set()
        model_release.set()
        await env.close()
