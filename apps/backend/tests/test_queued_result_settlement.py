# ruff: noqa: F811 - 夹具从其他测试模块导入后作参数
"""没有活动 Run 时，队列里的后台结论由结论本身结算卡片（``placeholder_settlement.settle_queued_results``）。

真实 actor、ReAct、``execute_terminal`` 后台命令、``command_results`` 与用户停止；模型是确定性替身（第二步
每 50ms 吐一个 chunk，真实停止按 chunk 检查取消信号），命令后端放行即退出 0。覆盖进入「没有活动 Run」的
三个时刻：结论入队之后、Run 落到终态（停止、失败）、重启收尾之后。
"""

import asyncio

import pytest
from sqlalchemy.exc import OperationalError

from app.assistant_transport.service.assistant_transport_service import AssistantTransportService
from app.core.workflow.message_queue.session_message import BackgroundResultBody, SessionMessage
from app.service import depends
from app.session_runtime.session_runtime_space_registry import session_runtime_spaces as spaces
from app.tools.tool_handler.terminal.command_job import CommandConclusion
from app.tools.tool_handler.terminal.command_results import command_results
from tests.command_job_fakes import FakeCommandJob
from tests.model_fixtures import stream_frames
from tests.test_background_placeholders import _ENDED_AT, _metadata, stored  # noqa: F401
from tests.test_reporting import _call, _Command, _runs, _send, _until, derived  # noqa: F401


class _StreamingModel:
    """第一步起一条后台命令；第二步持续流式输出，直到被放行、停止或断流。"""

    def __init__(self) -> None:
        self.streaming = asyncio.Event()
        self.release = asyncio.Event()
        self.broken = asyncio.Event()
        self.child_gate = asyncio.Event()  # 夹具收尾会放行它

    async def stream(self, messages, *, tools):
        inputs = [str(m.get("content")) for m in messages if m["role"] == "user"]
        if not any(m["role"] == "tool" for m in messages):
            call = _call("call-bg", "execute_terminal", {"intent": "build", "command": "build", "background": True})
            for frame in stream_frames([{"tool_calls": [call]}], finish_reason="tool_calls"):
                yield frame
            return
        if any("<background_result" in text for text in inputs):
            for frame in stream_frames([{"content": "saw result"}]):
                yield frame
            return
        self.streaming.set()
        for frame in stream_frames([{"content": "."}] * 400):
            yield frame
            if self.broken.is_set():
                raise RuntimeError("provider stream broke")
            if not self.release.is_set():
                await asyncio.sleep(0.05)

    async def close(self):
        pass


def _placeholder(session_id: int):
    return next(
        r.metadata
        for r in depends.get_session_context_crud().get(session_id, include_in_context=False)
        if r.message.get("tool_call_id") == "call-bg"
    )


def _queued(session_id: int) -> list[str]:
    return [m.kind for m in depends.get_session_message_queue().pending_nowait(session_id)]


async def _result_queued_while_streaming(derived) -> int:
    derived.model = _StreamingModel()
    session_id = derived.parent.id
    _send(session_id, derived.model_config.id, "go")
    await asyncio.wait_for(derived.model.streaming.wait(), 8)
    _Command.gate.set()
    await _until(session_id, lambda: "background_result" in _queued(session_id))
    # 结论到达时 Run 还在跑：卡片归它，随并入结算。
    assert _runs(session_id)[-1].status == "running" and _placeholder(session_id).status == "pending"
    return session_id


@pytest.mark.event_sink_failure_expected
@pytest.mark.parametrize(("ending", "run_status"), [("user_stop", "cancelled"), ("model_failure", "failed")])
async def test_a_result_the_run_never_merged_settles_its_card_when_the_run_ends(derived, ending, run_status):
    """Run 在并入结论之前被停止或失败：结论被扣在队列里，卡片在 Run 落定时按结论结算，不停在「收尾中」。"""
    session_id = await _result_queued_while_streaming(derived)
    if ending == "user_stop":
        await AssistantTransportService().cancel(session_id)
    else:
        derived.model.broken.set()
    await _until(session_id, lambda: _placeholder(session_id).status != "pending")

    assert _runs(session_id)[-1].status == run_status
    assert _placeholder(session_id).status == "completed"
    board = depends.get_conversation_state_service().get_state(session_id)["background"]["tasks"]
    assert [(t["toolCallId"], t["status"]) for t in board] == [("call-bg", "completed")]
    # 结论本身仍等主人开口时交给 Agent。
    assert _queued(session_id) == ["background_result"]


async def test_a_result_merged_by_the_running_run_is_settled_there(derived):
    """对照：Run 照常往下走时由并入结算，结论被消费。"""
    session_id = await _result_queued_while_streaming(derived)
    derived.model.release.set()
    await _until(session_id, lambda: _runs(session_id)[-1].final_output == "saw result")
    assert _placeholder(session_id).status == "completed" and _queued(session_id) == []


def test_a_result_arriving_while_idle_ends_at_its_own_time(stored) -> None:
    """按结论结算用结论产生的时刻作结束时间，不用结算那一刻（结算可能晚得多）。"""
    from app.core.tool.placeholder_settlement import settle_queued_results

    depends.get_session_message_queue().put(
        stored.session_id,
        SessionMessage.of(
            BackgroundResultBody(
                tool_call_id="call-bg", tool_name="execute_terminal", tool_result="{}", ended_at=_ENDED_AT
            )
        ),
    )
    settle_queued_results(stored.session_id)
    settled = _metadata(stored, "call-bg")
    assert settled.status == "completed" and settled.background.ended_at == _ENDED_AT
    # 其余占位不动：HITL 等决定、已结算的。
    assert _metadata(stored, "call-hitl").status == "pending"


async def test_restart_settles_the_cards_of_queued_results(stored) -> None:
    """重启收敛了 Run、结论已在队列里：卡片按结论结算（不推到「已中断」，也不留在「收尾中」）。"""
    run = depends.get_run_crud().create(stored.session_id, "running")
    depends.get_session_crud().set_current_run_id(stored.session_id, run.id)
    depends.get_session_message_queue().put(
        stored.session_id,
        SessionMessage.of(
            BackgroundResultBody(
                tool_call_id="call-bg",
                tool_name="execute_terminal",
                tool_result="{}",
                ended_at=_ENDED_AT,
                placeholder_display_data={"kind": "terminal-result", "output": "built"},
            )
        ),
    )
    spaces.bind_loop(asyncio.get_running_loop())
    try:
        await asyncio.to_thread(depends.get_recover_service().recover_after_restart)
    finally:
        await spaces.aclose()

    settled = _metadata(stored, "call-bg")
    assert depends.get_run_crud().get(run.id).status == "cancelled"
    assert (settled.status, settled.error) == ("completed", None)
    assert settled.display_data == {"kind": "terminal-result", "output": "built"}


def test_a_failed_card_settlement_keeps_the_result(stored, monkeypatch) -> None:
    """先入队再结算：结算写库失败时结论仍在队列里、只记录不抛，卡片之后随并入结算。

    故障注入点是按结论结算卡片的那次写库（对应 SQLite 写失败，如库被锁超时）；只证明先后顺序。
    """
    service = depends.get_session_context_service()

    def fail(*_args, **_kwargs):
        raise OperationalError("UPDATE session_contexts", {}, Exception("database is locked"))

    monkeypatch.setattr(service, "settle_by_results", fail)
    command_results.register(
        "call-bg", session_id=stored.session_id, run_id=None, label="terminal:make", job=FakeCommandJob()
    )
    try:
        # 结算失败只记录：结论已经投递，complete 照常报告投递成功。
        assert command_results.complete(stored.session_id, "call-bg", CommandConclusion({"exit_code": 0}))
    finally:
        command_results.drop_session(stored.session_id)

    assert _queued(stored.session_id) == ["background_result"]
    assert _metadata(stored, "call-bg").status == "pending"
