"""派生汇报：委派出的子 Session 每个 Run 落定都向派生方汇报。

真实 actor、ReAct、工具与 SQLite；只把模型流和命令进程换成可控替身。对标 Claude Code 实测：子 Agent
停下就汇报，还有后台工作时标为中间结果，之后被唤醒再汇报一次；汇报按 Session 关联，不绑定调用。
"""

import asyncio
import json
import threading
from types import SimpleNamespace

import pytest

from app.assistant_transport.service.assistant_transport_service import AssistantTransportService
from app.core.tool.multi_agent.session_tool_scope import main_agent_tool_surface
from app.core.workflow.branch import session_title
from app.core.workflow.cancel.run_cancellation_registry import cancellation_registry
from app.core.workflow.execution_state import runtime_context
from app.core.workflow.message_queue.session_message import RunLaunch, SessionMessage, UserInputBody
from app.models.message_context.message_metadata.user_message_metadata import UserInputPresentation
from app.service import depends
from app.session_runtime.session_runtime_space_registry import session_runtime_spaces as spaces
from app.tools.terminal_runtime.command.execution_result import ExecutionResult
from app.tools.tool_handler.terminal import execute_terminal
from app.tools.tool_handler.terminal.command_results import command_results
from tests.actor_settle_support import wait_session_settled
from tests.model_config_fixtures import create_model_config
from tests.model_fixtures import stream_frames

ASSIGNMENT = "child-work"


def _call(call_id: str, name: str, args: dict) -> dict:
    return {
        "index": 0,
        "id": call_id,
        "type": "function",
        "function": {"name": name, "arguments": json.dumps(args)},
    }


class _Model:
    """按请求里出现的输入决定回复；父子 Session 共用这一个替身，靠输入区分是谁在请求。"""

    def __init__(
        self,
        child_plan: str,
        *,
        parent_waits: bool = False,
        waits_for_final: bool = False,
        hold_follow_up: bool = False,
    ) -> None:
        self.child_plan = child_plan  # "answer" | "background" | "block"
        # 子 Session 收到后台结论后的那个 Run 停在模型请求里，直到 ``child_gate`` 放行。
        self.hold_follow_up = hold_follow_up
        # 父 Agent 委派后调用 ``wait_messages`` 挂起等子 Session，而不是直接答复。
        self.parent_waits = parent_waits
        # 父 Agent 一直等到最终汇报（或停止通知）才答复：中间汇报叫醒它后再等。
        self.waits_for_final = waits_for_final
        self.child_gate = asyncio.Event()
        self.parent_reports: list[str] = []
        self.parent_notices: list[str] = []
        self.child_started = asyncio.Event()

    async def stream(self, messages, *, tools):
        inputs = [str(m.get("content")) for m in messages if m["role"] == "user"]
        tools_done = [m for m in messages if m["role"] == "tool"]
        if any('from="parent"' in text and ASSIGNMENT in text for text in inputs):
            frames = await self._child(inputs, tools_done)
        else:
            frames = await self._parent(inputs, tools_done)
        for frame in frames:
            yield frame

    async def _child(self, inputs, tools_done):
        self.child_started.set()
        if self.child_plan == "block":
            await self.child_gate.wait()
        if self.child_plan == "background" and not tools_done:
            call = _call(
                "child-bg",
                "execute_terminal",
                {"intent": "build", "command": "build", "background": True},
            )
            return stream_frames([{"tool_calls": [call]}], finish_reason="tool_calls")
        finished = any("<background_result" in text for text in inputs)
        if finished and self.hold_follow_up:
            await self.child_gate.wait()
        return stream_frames([{"content": "child done" if finished else "child result"}])

    async def _parent(self, inputs, tools_done):
        reports = [text for text in inputs if "report=" in text]
        if not tools_done and not reports:
            call = _call(
                "call-delegate",
                "delegate_task",
                {
                    "child_agent_id": "general-purpose",
                    "agent_name": "review",
                    "message": ASSIGNMENT,
                },
            )
            return stream_frames([{"tool_calls": [call]}], finish_reason="tool_calls")
        final = any('report="final"' in text for text in reports)
        settled = final or any(
            "which you derived" in text or "The backend restarted" in text for text in inputs
        )
        if self.waits_for_final and not settled:
            await self.child_started.wait()
            call = _call(f"call-wait-{len(tools_done)}", "wait_messages", {})
            return stream_frames([{"tool_calls": [call]}], finish_reason="tool_calls")
        if self.parent_waits and len(tools_done) == 1 and not reports:
            # 子 Session 的 Run 开起来之后才有可等的东西。
            await self.child_started.wait()
            call = _call("call-wait", "wait_messages", {})
            return stream_frames([{"tool_calls": [call]}], finish_reason="tool_calls")
        self.parent_reports = reports
        self.parent_notices = [text for text in inputs if "<system_notice" in text]
        return stream_frames([{"content": f"parent saw {len(reports)} reports"}])

    async def close(self):
        pass


class _Command:
    """后台命令替身：放行前一直在跑。"""

    gate = threading.Event()

    def __init__(self) -> None:
        self.stopped = False

    def execute(self, command, cwd, timeout, output, **kwargs):
        assert self.gate.wait(10) or self.stopped, "command was never released"
        output.feed(b"built\n")
        output.finish()
        # 被停下时如实报取消（真实执行后端同样如此），结论因此是单停的回执。
        return ExecutionResult(end="cancelled") if self.stopped else ExecutionResult(end="exited", exit_code=0)

    def stop(self):
        self.stopped = True
        self.gate.set()


@pytest.fixture
async def derived(backend_env, tmp_path, monkeypatch):
    model_config = create_model_config(
        name="test",
        base_url="http://127.0.0.1",
        api_key="test",
        model_name="test",
        context_window_k=96,
        effort_levels=("low", "high", "max"),
        supports_image=False,
    )
    workspace = depends.get_workspace_service().create_workspace("ws", str(tmp_path))
    parent = depends.get_session_service().create_session(
        workspace.id, "parent", tool_surface=main_agent_tool_surface()
    )
    state = SimpleNamespace(model=None, parent=parent, model_config=model_config)

    _Command.gate = threading.Event()
    monkeypatch.setattr(execute_terminal, "LocalExecutionBackend", _Command)
    monkeypatch.setattr(runtime_context, "build_chat_model", lambda _settings: state.model)
    monkeypatch.setattr(session_title, "should_launch", lambda *_: False)
    spaces.bind_loop(asyncio.get_running_loop())
    command_results.open()
    try:
        yield state
    finally:
        _Command.gate.set()
        if state.model is not None:
            state.model.child_gate.set()
        await asyncio.to_thread(command_results.close)
        await spaces.aclose()
        command_results.open()


def _send(session_id: int, model_config_id: str, text: str) -> None:
    spaces.enqueue(
        session_id,
        SessionMessage.of(
            UserInputBody(
                text=text,
                launch=RunLaunch(model_config_id=model_config_id),
                presentation=UserInputPresentation(text=text),
            )
        ),
    )


def _child_id(parent_id: int) -> int:
    [child] = depends.get_session_service().list_derived_sessions(parent_id)
    return child.id


def _runs(session_id: int):
    return depends.get_run_crud().list_by_session(session_id)


def _pending_kinds(session_id: int) -> list[str]:
    return [message.kind for message in depends.get_session_message_queue().pending_nowait(session_id)]


async def _settle(*session_ids: int) -> None:
    for session_id in session_ids:
        spaces.get_or_create(session_id)
        await wait_session_settled(session_id)


async def _until(session_id: int, ready) -> None:
    """物化 Session 的 actor 后短间隔轮询，直到条件成立。"""
    spaces.get_or_create(session_id)
    async with asyncio.timeout(8):
        while True:
            if await asyncio.to_thread(ready):
                return
            await asyncio.sleep(0.02)


async def test_delegation_completes_at_once_and_the_child_reports_its_run(derived):
    """委派调用当场完成（没有后台占位）；子 Session 的 Run 落定后，结论以 Agent 消息汇报、开出父 Run。"""
    derived.model = _Model("answer")
    _send(derived.parent.id, derived.model_config.id, "start")
    await asyncio.wait_for(derived.model.child_started.wait(), 8)
    child_id = _child_id(derived.parent.id)
    await _settle(child_id, derived.parent.id)

    rows = depends.get_session_context_crud().get(derived.parent.id)
    [delegate] = [r for r in rows if r.message.get("tool_call_id") == "call-delegate"]
    assert delegate.metadata.status == "completed" and delegate.metadata.background is None
    assert [run.final_output for run in _runs(derived.parent.id)] == [
        "parent saw 0 reports",
        "parent saw 1 reports",
    ]
    [report] = derived.model.parent_reports
    assert f'source_session_id="{child_id}"' in report
    assert 'report="final" status="completed"' in report and "child result" in report
    child = depends.get_session_service().get_session(child_id)
    assert child.extra.deriving_call_id == "call-delegate"


async def test_background_work_makes_the_first_report_intermediate(derived):
    """子 Session 答复时后台命令还在跑：先报中间结果，它不开父 Session 的新 Run、留在队列里；命令结束唤醒子
    Session 再落定，报最终结果，开出的那一个 Run 把两条汇报一并收下。"""
    derived.model = _Model("background")
    _send(derived.parent.id, derived.model_config.id, "start")
    await asyncio.wait_for(derived.model.child_started.wait(), 8)
    child_id = _child_id(derived.parent.id)

    # 下游的后台命令还在跑，「整体静止」等不到：直接等父 Session 落定、中间汇报进队列。
    await _until(
        derived.parent.id,
        lambda: _pending_kinds(derived.parent.id) == ["agent_message"]
        and _runs(derived.parent.id)[-1].status == "completed",
    )
    await asyncio.sleep(0.2)
    assert [run.final_output for run in _runs(derived.parent.id)] == ["parent saw 0 reports"]
    # 中间汇报记下落定那一刻还在跑什么，派生方读到的收尾提醒据此点名。
    [held] = depends.get_session_message_queue().pending_nowait(derived.parent.id)
    assert held.body.source.report.ending == "interim" and len(held.body.source.report.still_running) == 1

    _Command.gate.set()
    await _until(derived.parent.id, lambda: len(derived.model.parent_reports) == 2)
    await _settle(child_id, derived.parent.id)
    assert [run.final_output for run in _runs(child_id)] == ["child result", "child done"]
    assert [run.final_output for run in _runs(derived.parent.id)] == ["parent saw 0 reports", "parent saw 2 reports"]
    first, second = derived.model.parent_reports
    assert 'report="interim" status="completed"' in first and "do not present it as its conclusion" in first
    assert 'report="final"' in second and "child done" in second and "nothing left running" in second


@pytest.mark.parametrize("stop", ["user", "parent"])
async def test_stopped_children_do_not_wake_the_deriver(derived, stop):
    """用户停止子 Session：只留一条不唤醒的通知；上游收回：什么也不交，父 Agent 已不要它的结果。"""
    derived.model = _Model("block")
    _send(derived.parent.id, derived.model_config.id, "start")
    await asyncio.wait_for(derived.model.child_started.wait(), 8)
    child_id = _child_id(derived.parent.id)
    if stop == "user":
        await AssistantTransportService().cancel(child_id)
    else:
        await asyncio.to_thread(spaces.get_or_create(child_id).actor.request_recall)
    derived.model.child_gate.set()
    await _until(child_id, lambda: _runs(child_id)[-1].status != "running")
    await _settle(child_id, derived.parent.id)

    assert _runs(child_id)[-1].end_reason == f"{stop}_cancelled"
    assert [run.final_output for run in _runs(derived.parent.id)] == ["parent saw 0 reports"]
    assert _pending_kinds(derived.parent.id) == (["notice"] if stop == "user" else [])


async def test_runs_the_user_opens_in_the_child_are_not_reported(derived):
    """用户直接和子 Session 对话开出的 Run 是用户与它之间的事，不向派生方汇报。"""
    derived.model = _Model("answer")
    _send(derived.parent.id, derived.model_config.id, "start")
    await asyncio.wait_for(derived.model.child_started.wait(), 8)
    child_id = _child_id(derived.parent.id)
    await _settle(child_id, derived.parent.id)

    _send(child_id, derived.model_config.id, f"from the user: {ASSIGNMENT}")
    await _settle(child_id, derived.parent.id)
    assert len(_runs(child_id)) == 2
    assert len(_runs(derived.parent.id)) == 2
    assert _pending_kinds(derived.parent.id) == []


async def test_wait_messages_waits_for_an_active_child(derived):
    """子 Session 还在跑时 ``wait_messages`` 挂起；子 Session 落定后无可等待。"""
    from app.core.tool.handler.wait_messages import WaitMessagesTool

    derived.model = _Model("block")
    _send(derived.parent.id, derived.model_config.id, "start")
    await asyncio.wait_for(derived.model.child_started.wait(), 8)
    context = SimpleNamespace(session_id=derived.parent.id, run_id=None, tool_call_id="call-wait")
    waiting = await asyncio.to_thread(WaitMessagesTool().execute, execution_context=context)
    assert waiting.suspend and "review" in (waiting.content or "")

    derived.model.child_gate.set()
    await _settle(_child_id(derived.parent.id), derived.parent.id)
    done = await asyncio.to_thread(WaitMessagesTool().execute, execution_context=context)
    assert done.status == "error" and not done.suspend


async def test_wait_messages_waits_when_a_result_already_arrived_unmerged(derived):
    """转到后台的命令在模型调用 ``wait_messages`` 之前就结束了：结论已在队列里、还没并入上下文。此时有东西
    可等（下一步就会看到），应当照常等待（prepare_input 见到可唤醒消息直接继续），而不是报「无可等待」。"""
    from app.core.tool.handler.wait_messages import WaitMessagesTool
    from app.core.workflow.message_queue.message_bodies.background_result import (
        BackgroundResultBody,
    )

    depends.get_session_message_queue().put(
        derived.parent.id,
        SessionMessage.of(
            BackgroundResultBody(
                tool_call_id="call-bg",
                tool_name="execute_terminal",
                tool_result="[exit_code=0] done",
                ended_at="2026-12-05T00:00:00+00:00",
            )
        ),
    )
    context = SimpleNamespace(session_id=derived.parent.id, run_id=1, tool_call_id="call-wait")
    observation = await asyncio.to_thread(WaitMessagesTool().execute, execution_context=context)
    assert observation.status == "success" and observation.suspend


async def test_withdrawing_the_turn_recalls_its_child_and_drops_its_report(derived):
    """撤回发起委派的那一回合：这一回合派生的子 Session 以 ``parent`` 收回，不再汇报。"""
    derived.model = _Model("block")
    _send(derived.parent.id, derived.model_config.id, "start")
    await asyncio.wait_for(derived.model.child_started.wait(), 8)
    child_id = _child_id(derived.parent.id)
    parent_actor = spaces.get_or_create(derived.parent.id).actor
    await _until(
        derived.parent.id,
        lambda: not parent_actor.driving and _runs(derived.parent.id)[-1].status == "completed",
    )
    target = depends.get_session_context_service().latest_user_input(derived.parent.id)

    await AssistantTransportService().withdraw(derived.parent.id, target.message_id)
    derived.model.child_gate.set()
    await _settle(child_id, derived.parent.id)

    assert _runs(child_id)[-1].end_reason == "parent_cancelled"
    assert len(_runs(derived.parent.id)) == 1
    assert _pending_kinds(derived.parent.id) == []


async def _waiting_parent(derived) -> int:
    """父 Agent 委派后在 ``wait_messages`` 上挂起，子 Session 卡在模型调用里；返回子 Session id。"""
    derived.model = _Model("block", parent_waits=True)
    _send(derived.parent.id, derived.model_config.id, "start")
    await asyncio.wait_for(derived.model.child_started.wait(), 8)
    await _until(derived.parent.id, lambda: _runs(derived.parent.id)[-1].status == "suspended")
    return _child_id(derived.parent.id)


async def test_a_deriver_waiting_on_a_stopped_child_wakes_up(derived):
    """父 Agent 挂起等子 Session 时，子 Session 被用户停止就不会再汇报：停止通知唤醒同一个父 Run，
    父 Agent 读到通知后自行收尾，不会一直挂着。"""
    child_id = await _waiting_parent(derived)
    await AssistantTransportService().cancel(child_id)
    derived.model.child_gate.set()
    await _settle(derived.parent.id)

    [run] = _runs(derived.parent.id)
    assert run.status == "completed" and run.final_output == "parent saw 0 reports"
    [notice] = [text for text in derived.model.parent_notices if "which you derived" in text]
    assert f"session {child_id}" in notice and "stopped" in notice


async def test_a_child_yielding_its_approval_is_not_reported_as_stopped_by_the_user(derived):
    """子 Agent 的批准显示在父会话页上，那里来了用户输入：子 Agent 的驱动让位停下。用户没有停它，
    派生方读到的是「它让位暂停、可用 session_send 接着来」，而不是「用户停止了它、连同后台工作」。"""
    child_id = await _waiting_parent(derived)
    run_id = _runs(child_id)[-1].id
    spaces.get_or_create(child_id).actor.cancel_drive(run_id)
    derived.model.child_gate.set()
    await _settle(child_id, derived.parent.id)

    assert _runs(child_id)[-1].end_reason == "yielded_to_user"
    [notice] = [text for text in derived.model.parent_notices if "which you derived" in text]
    assert "paused because the user sent a new message" in notice
    assert "The user stopped" not in notice


async def test_stopping_an_idle_child_with_work_below_wakes_the_waiting_deriver(derived):
    """子 Session 答完了、后台命令还在跑（中间汇报已交），父 Agent 在 ``wait_messages`` 上等最终汇报。用户停掉
    空闲的子 Session：没有 Run 可落定，停止只收回它的命令；停止通知照样叫醒父 Agent，不然它一直挂着。"""
    derived.model = _Model("background", waits_for_final=True)
    _send(derived.parent.id, derived.model_config.id, "start")
    await asyncio.wait_for(derived.model.child_started.wait(), 8)
    child_id = _child_id(derived.parent.id)
    await _until(
        derived.parent.id,
        lambda: _runs(child_id)[-1].status == "completed" and _runs(derived.parent.id)[-1].status == "suspended"
        and _pending_kinds(derived.parent.id) == [],
    )
    child_run = _runs(child_id)[-1].id

    await AssistantTransportService().cancel(child_id)
    await _settle(derived.parent.id)

    # 子 Session 没有新 Run、原来的 Run 不动；命令被收回。
    assert [run.id for run in _runs(child_id)] == [child_run] and _runs(child_id)[-1].status == "completed"
    assert command_results.pending(child_id) == []
    [parent_run] = _runs(derived.parent.id)
    assert parent_run.status == "completed"
    [notice] = [text for text in derived.model.parent_notices if "which you derived" in text]
    assert f"session {child_id}" in notice and "the work still running under it" in notice


async def test_single_stopping_an_idle_childs_command_lets_it_report_its_final_result(derived):
    """子 Session 答完了、后台命令还在跑，父 Agent 在等最终汇报。用户单停那条命令：回执要让空闲的子 Session
    开 Run 收尾、交最终汇报（它欠派生方一份），不然父 Agent 一直挂着。对齐 Claude Code 实测。"""
    derived.model = _Model("background", waits_for_final=True)
    _send(derived.parent.id, derived.model_config.id, "start")
    await asyncio.wait_for(derived.model.child_started.wait(), 8)
    child_id = _child_id(derived.parent.id)
    await _until(
        derived.parent.id,
        lambda: _runs(child_id)[-1].status == "completed" and _runs(derived.parent.id)[-1].status == "suspended"
        and _pending_kinds(derived.parent.id) == [],
    )

    await asyncio.to_thread(AssistantTransportService().cancel_tool_call, child_id, "child-bg")
    await _until(child_id, lambda: len(_runs(child_id)) == 2 and _runs(child_id)[-1].status == "completed")
    await _settle(child_id, derived.parent.id)

    assert [run.final_output for run in _runs(child_id)] == ["child result", "child done"]
    [parent_run] = _runs(derived.parent.id)
    assert parent_run.status == "completed"
    assert any('report="final"' in text for text in derived.model.parent_reports)


async def test_a_child_about_to_run_again_does_not_report_final(derived):
    """子 Session 的 Run 落定后、汇报判定之前，后台命令的结论已经投进它自己的队列（作业登记随之移除）：它马上会
    再跑、再汇报，这份汇报不能是「最终」，否则派生方收到两份「最终」、提前收尾。用「结论到达后的 Run 正在跑」
    把这个空档定住来判定。"""
    from app.core.orchestration.reporting import DerivedReport

    derived.model = _Model("background", hold_follow_up=True)
    _send(derived.parent.id, derived.model_config.id, "start")
    await asyncio.wait_for(derived.model.child_started.wait(), 8)
    child_id = _child_id(derived.parent.id)
    await _until(child_id, lambda: bool(command_results.live_background(child_id)))
    await _until(child_id, lambda: _runs(child_id)[-1].status == "completed")

    _Command.gate.set()
    await _until(child_id, lambda: len(_runs(child_id)) == 2 and not command_results.has_work(child_id))

    assert await asyncio.to_thread(DerivedReport._ending, child_id) == "interim"
    derived.model.child_gate.set()
    await _settle(child_id, derived.parent.id)


async def test_the_parent_board_carries_the_childs_running_command_until_it_ends(derived, monkeypatch):
    """对齐 Claude Code：子 Agent 答完了、它的后台命令还在跑——父 Session 看板上的子 Agent 条目挂着这条命令
    （带所属会话，前端按它单停）；命令结束后子项随之消失。登记表变化经监听方沿派生方链刷新上级看板。"""
    from app import lifespan

    command_results.set_listener(lifespan._on_background_changed)
    monkeypatch.setattr(lifespan, "get_conversation_state_service", depends.get_conversation_state_service)
    state_service = depends.get_conversation_state_service()
    derived.model = _Model("background")
    _send(derived.parent.id, derived.model_config.id, "start")
    await asyncio.wait_for(derived.model.child_started.wait(), 8)
    child_id = _child_id(derived.parent.id)

    def child_entry():
        board = state_service.get_state(derived.parent.id)["background"]["tasks"]
        [entry] = [item for item in board if item["kind"] == "session"]
        return entry

    await _until(derived.parent.id, lambda: bool(command_results.live_background(child_id)))
    await _until(derived.parent.id, lambda: child_entry()["subtasks"] != [])
    [subtask] = child_entry()["subtasks"]
    assert subtask["kind"] == "command" and subtask["sessionId"] == child_id
    assert subtask["toolCallId"] == "child-bg" and subtask["label"] == "build"

    _Command.gate.set()
    await _until(derived.parent.id, lambda: child_entry()["subtasks"] == [])
    command_results.set_listener(None)


async def test_batch_and_single_session_open_agree(derived):
    """「没了结」的两个求值方向（逐个 ``session_open``、整棵树 ``open_in``）在同一份数据上答案一致：子 Session
    答完、后台命令还在跑时都说没了结，命令结束、汇报交完后都说了结了。"""
    from app.core.orchestration.outstanding_work import OutstandingWork

    def both() -> tuple[frozenset[int], frozenset[int]]:
        tree = depends.get_session_crud().list_derivation_tree(derived.parent.id)
        single = frozenset(node.id for node in tree if OutstandingWork.session_open(node.id))
        return OutstandingWork.open_in(tree), single

    derived.model = _Model("background")
    _send(derived.parent.id, derived.model_config.id, "start")
    await asyncio.wait_for(derived.model.child_started.wait(), 8)
    child_id = _child_id(derived.parent.id)
    await _until(child_id, lambda: _runs(child_id)[-1].status == "completed")
    batch, single = await asyncio.to_thread(both)
    assert batch == single == frozenset({child_id})

    _Command.gate.set()
    await _settle(child_id, derived.parent.id)
    batch, single = await asyncio.to_thread(both)
    assert batch == single == frozenset()


async def test_stopping_a_settled_idle_child_tells_nobody(derived):
    """子 Session 什么都不剩时停止不改变任何事：不给派生方留通知，免得把它白叫醒。"""
    derived.model = _Model("answer")
    _send(derived.parent.id, derived.model_config.id, "start")
    await asyncio.wait_for(derived.model.child_started.wait(), 8)
    child_id = _child_id(derived.parent.id)
    await _settle(child_id, derived.parent.id)
    parent_runs = len(_runs(derived.parent.id))

    await AssistantTransportService().cancel(child_id)
    await _settle(child_id, derived.parent.id)
    assert _pending_kinds(derived.parent.id) == []
    assert len(_runs(derived.parent.id)) == parent_runs


async def test_a_delegated_child_cannot_be_deleted_on_its_own(derived):
    """委派子 Agent 归派生方所有、只随它删除：单独删除被拒，子会话与派生方的等待都不受影响。"""
    from app.models.errors.deletion_errors import SessionNotDeletableError

    child_id = await _waiting_parent(derived)
    with pytest.raises(SessionNotDeletableError):
        await depends.get_session_service().delete_session_tree(child_id)
    assert not cancellation_registry.is_cancelled(child_id)
    assert depends.get_session_service().get_session(child_id).id == child_id
    derived.model.child_gate.set()
    await _settle(child_id, derived.parent.id)
    assert _runs(child_id)[-1].status == "completed"


async def test_a_deriver_waiting_across_a_restart_wakes_up(derived):
    """重启收敛了父 Agent 在等的子 Session：重启通知唤醒挂起的父 Run，而不是让它一直挂着。"""
    from app.service.recover_service import RecoverService

    child_id = await _waiting_parent(derived)
    # 模拟进程退出：执行被直接中止，子 Run 留在 running，父 Run 留在 suspended。
    await spaces.aclose()
    derived.model.child_gate.set()
    spaces.bind_loop(asyncio.get_running_loop())
    await asyncio.to_thread(RecoverService().recover_after_restart)
    await _settle(derived.parent.id)

    assert _runs(child_id)[-1].end_reason == "runtime_restarted"
    [run] = _runs(derived.parent.id)
    assert run.status == "completed"
    assert any("The backend restarted" in text for text in derived.model.parent_notices)


async def test_a_deriver_waiting_on_an_idle_child_across_a_restart_wakes_up(derived):
    """子 Session 已答复（中间汇报）、名下后台命令还在跑，父 Agent 挂在 wait_messages 上等最终结果；重启后
    命令没了、子 Session 空闲不会再汇报：父 Agent 也要收到重启通知醒来，并被告知子会话还在、可续上。"""
    from app.service.recover_service import RecoverService

    derived.model = _Model("background", waits_for_final=True)
    _send(derived.parent.id, derived.model_config.id, "start")
    await asyncio.wait_for(derived.model.child_started.wait(), 8)
    child_id = _child_id(derived.parent.id)
    await _until(
        derived.parent.id,
        lambda: _runs(child_id)[-1].status == "completed"
        and _runs(derived.parent.id)[-1].status == "suspended"
        and not _pending_kinds(derived.parent.id),
    )
    # 模拟进程退出：执行被直接中止，后台命令随进程消失（登记表清空、不投递结论）。
    await spaces.aclose()
    command_results.drop_session(child_id)
    spaces.bind_loop(asyncio.get_running_loop())
    await asyncio.to_thread(RecoverService().recover_after_restart)
    await _until(derived.parent.id, lambda: _runs(derived.parent.id)[-1].status == "completed")

    [notice] = [text for text in derived.model.parent_notices if "The backend restarted" in text]
    assert f"{child_id} (" in notice and "session_send" in notice


# ── 收回赶不上已写完成的 Run：收回截止挡住迟到的汇报 ──────────────────────────────────────


class _ReleaseGatedModel(_Model):
    """子 Session 的驱动在 ``close()`` 上停住：Run 已写 completed，执行者还没释放（真实的收尾窗口）。"""

    def __init__(self) -> None:
        super().__init__("answer")
        # 父、子 Session 共用这一个替身：按驱动所在的 task 记「这是子 Session 的驱动」，不能记成实例上的一个
        # 布尔值——两边的流式交错时，后流的一方会把它改掉，父 Session 的收尾就会被错当成子 Session 的停住。
        self.child_drives: set[asyncio.Task] = set()
        self.release = asyncio.Event()
        self.child_releasing = asyncio.Event()

    async def stream(self, messages, *, tools):
        inputs = [str(m.get("content")) for m in messages if m["role"] == "user"]
        if any('from="parent"' in t and ASSIGNMENT in t for t in inputs):
            self.child_drives.add(asyncio.current_task())
        async for frame in super().stream(messages, tools=tools):
            yield frame

    async def close(self):
        if asyncio.current_task() in self.child_drives:
            self.child_releasing.set()
            await self.release.wait()


async def _parent_idle_with_child_releasing(derived) -> int:
    derived.model = _ReleaseGatedModel()
    _send(derived.parent.id, derived.model_config.id, "start")
    await asyncio.wait_for(derived.model.child_releasing.wait(), 8)
    child_id = _child_id(derived.parent.id)
    parent_actor = spaces.get_or_create(derived.parent.id).actor
    await _until(
        derived.parent.id,
        lambda: not parent_actor.driving and _runs(derived.parent.id)[-1].status == "completed",
    )
    assert _runs(child_id)[-1].status == "completed" and spaces.get_or_create(child_id).actor.driving
    return child_id


async def test_withdrawal_while_the_child_is_releasing_drops_its_report(derived):
    child_id = await _parent_idle_with_child_releasing(derived)
    target = depends.get_session_context_service().latest_user_input(derived.parent.id)

    await AssistantTransportService().withdraw(derived.parent.id, target.message_id)
    derived.model.release.set()
    await _settle(child_id, derived.parent.id)

    assert [run.final_output for run in _runs(derived.parent.id)] == ["parent saw 0 reports"]
    assert _pending_kinds(derived.parent.id) == []


async def test_a_recalled_deriver_is_not_restarted_by_a_releasing_child(derived):
    """父 Session 自己被它的派生方收回（逐层向下收回到子 Session），子 Session 的迟到汇报不再开出父 Run。"""
    child_id = await _parent_idle_with_child_releasing(derived)

    # 父 Session 在这里是顶层会话，没有派生方可记截止；直接走它被收回时的停止，收回照常逐层落到子 Session。
    await spaces.get_or_create(derived.parent.id).actor._cancel("parent")
    await _until(child_id, lambda: cancellation_registry.is_cancelled(child_id))
    derived.model.release.set()
    await _settle(child_id, derived.parent.id)

    assert [run.final_output for run in _runs(derived.parent.id)] == ["parent saw 0 reports"]
    assert _pending_kinds(derived.parent.id) == []


async def test_a_releasing_child_still_reports_without_a_recall(derived):
    """对照：同一收尾窗口、不收回，汇报照常开出父 Run。"""
    child_id = await _parent_idle_with_child_releasing(derived)
    derived.model.release.set()
    # 汇报在子 Session 释放执行者时才投出，可能晚于它的落定：等父 Run 真的开出来。
    await _until(derived.parent.id, lambda: len(_runs(derived.parent.id)) == 2)
    await _settle(child_id, derived.parent.id)

    assert [run.final_output for run in _runs(derived.parent.id)] == [
        "parent saw 0 reports",
        "parent saw 1 reports",
    ]


@pytest.mark.parametrize("gate", ["before_transaction", "inside_transaction"])
async def test_withdrawal_while_the_report_is_being_delivered_drops_it(derived, monkeypatch, gate):
    """子 Session 已释放、汇报还没入队时撤回：判定与入队在同一写事务里，迟到的汇报两头都漏不掉。

    ``before_transaction``：汇报还没开事务，撤回整个做完（截止先提交），汇报事务随后看到截止放弃。
    ``inside_transaction``：汇报事务已持写锁，撤回写截止要排在它之后，提交后撤回事务删掉这份汇报。
    """
    from app.core.orchestration import reporting

    arrived, release = threading.Event(), threading.Event()

    def hold() -> None:
        arrived.set()
        assert release.wait(10), "report was never released"

    if gate == "before_transaction":
        begin = reporting.begin_immediate

        def gated_begin(factory):
            hold()
            return begin(factory)

        monkeypatch.setattr(reporting, "begin_immediate", gated_begin)
    else:
        enqueue = spaces.enqueue

        def gated_enqueue(session_id, message, **kwargs):
            if message.kind == "agent_message" and message.body.source.report is not None:
                hold()
            return enqueue(session_id, message, **kwargs)

        monkeypatch.setattr(spaces, "enqueue", gated_enqueue)
    derived.model = _Model("answer")
    try:
        _send(derived.parent.id, derived.model_config.id, "start")
        assert await asyncio.to_thread(arrived.wait, 8)
        child_id = _child_id(derived.parent.id)
        parent_actor = spaces.get_or_create(derived.parent.id).actor
        await _until(derived.parent.id, lambda: not parent_actor.driving)
        target = depends.get_session_context_service().latest_user_input(derived.parent.id)
        withdrawal = asyncio.create_task(
            AssistantTransportService().withdraw(derived.parent.id, target.message_id)
        )
        if gate == "before_transaction":
            await withdrawal
        else:
            await asyncio.sleep(0.1)
            assert not withdrawal.done()  # 截止的写入排在持写锁的汇报事务之后
        release.set()
        await withdrawal
        await _settle(child_id, derived.parent.id)
    finally:
        release.set()

    assert [run.final_output for run in _runs(derived.parent.id)] == ["parent saw 0 reports"]
    assert _pending_kinds(derived.parent.id) == []


async def test_new_work_after_a_recall_is_reported(derived):
    """收回之后派生方交来新工作：新 Run 编号在截止之后，照常汇报。"""
    from app.core.workflow.message_queue.session_message import AgentMessageBody
    from app.models.message_context.conversation_input import MessageSource

    derived.model = _Model("answer")
    _send(derived.parent.id, derived.model_config.id, "start")
    await asyncio.wait_for(derived.model.child_started.wait(), 8)
    child_id = _child_id(derived.parent.id)
    await _settle(child_id, derived.parent.id)
    await asyncio.to_thread(spaces.get_or_create(child_id).actor.request_recall)
    await _settle(child_id, derived.parent.id)

    spaces.enqueue(
        child_id,
        SessionMessage.of(
            AgentMessageBody(
                text=f"{ASSIGNMENT} again",
                source=MessageSource(session_id=derived.parent.id, name="parent", from_deriver=True),
                launch=RunLaunch(model_config_id=derived.model_config.id),
            )
        ),
    )
    await _settle(child_id, derived.parent.id)

    assert len(_runs(child_id)) == 2
    assert _runs(derived.parent.id)[-1].final_output == "parent saw 2 reports"


class _FailingChildModel(_Model):
    """子 Session 先起一条后台命令，下一步模型请求失败；派生方委派后等一次，收到汇报就答复。

    之后派生方发「继续」：子 Session 读到扣在队列里的后台结论，答完交最终汇报。
    """

    def __init__(self) -> None:
        super().__init__("background")
        self.child_failed = False

    async def _child(self, inputs, tools_done):
        self.child_started.set()
        if any("<background_result" in text for text in inputs):
            return stream_frames([{"content": "child done"}])
        if not tools_done:
            return await super()._child(inputs, tools_done)
        self.child_failed = True
        raise RuntimeError("provider exploded")

    async def _parent(self, inputs, tools_done):
        reports = [text for text in inputs if "report=" in text]
        if not tools_done and not reports:
            return await super()._parent(inputs, tools_done)
        if not reports and len(tools_done) == 1:
            await self.child_started.wait()
            return stream_frames([{"tool_calls": [_call("call-wait", "wait_messages", {})]}], finish_reason="tool_calls")
        self.parent_reports = reports
        return stream_frames([{"content": f"parent saw {len(reports)} reports"}])


async def test_a_failed_child_with_work_still_running_reports_paused_and_does_not_strand_its_deriver(derived):
    """子 Session 的 Run 失败时名下后台命令还在跑：额度清零、它不会自己接着跑，所以交「已暂停」而不是中间结果，
    叫醒挂在 ``wait_messages`` 上的派生方；之后命令结束，结论扣在子 Session、派生方不再被叫醒，也没有可等的。
    派生方发一条消息（主人的话重置额度）让它继续：它收下扣着的结论，交最终汇报。"""
    from app.core.orchestration.outstanding_work import OutstandingWork
    from app.core.tool.handler.wait_messages import WaitMessagesTool
    from app.core.tool.multi_agent.agent_message import prepare_agent_message
    from app.models.message_context.conversation_input import MessageSource

    derived.model = _FailingChildModel()
    _send(derived.parent.id, derived.model_config.id, "start")
    await asyncio.wait_for(derived.model.child_started.wait(), 8)
    child_id = _child_id(derived.parent.id)

    # 子 Session 失败，挂起的派生方被「已暂停」叫醒（同一个 Run）、答复（不再挂着）。
    await _until(derived.parent.id, lambda: len(derived.model.parent_reports) == 1)
    await _until(derived.parent.id, lambda: _runs(derived.parent.id)[-1].status == "completed")
    [paused] = derived.model.parent_reports
    assert 'report="paused" status="failed"' in paused and "its last run failed" in paused
    assert "do not wait for it" in paused and "(build)" in paused
    assert [run.status for run in _runs(child_id)] == ["failed"]
    # 不再算没了结（等待、看板「进行中」、分叉入口同一口径），但名下的命令仍在跑、停止仍要收回它。
    tree = depends.get_session_crud().list_derivation_tree(derived.parent.id)
    assert not await asyncio.to_thread(OutstandingWork.session_open, child_id)
    assert await asyncio.to_thread(OutstandingWork.open_in, tree) == frozenset()
    assert await asyncio.to_thread(OutstandingWork.has_running_work, child_id)

    # 命令结束：结论扣在子 Session，不开 Run，派生方也不被叫醒；派生方没有可等的。
    _Command.gate.set()
    await _until(child_id, lambda: "background_result" in _pending_kinds(child_id))
    await asyncio.sleep(0.3)
    assert [run.status for run in _runs(child_id)] == ["failed"]
    assert len(_runs(derived.parent.id)) == 1
    context = SimpleNamespace(session_id=derived.parent.id, run_id=None, tool_call_id="call-wait-again")
    nothing = await asyncio.to_thread(WaitMessagesTool().execute, execution_context=context)
    assert nothing.status == "error" and not nothing.suspend

    # 派生方让它继续：主人的话开出 Run，扣着的结论随之并入，交最终汇报。
    launch = RunLaunch.from_run(_runs(child_id)[-1])
    spaces.enqueue(
        child_id,
        prepare_agent_message(
            f"{ASSIGNMENT}: continue",
            source=MessageSource(session_id=derived.parent.id, name="parent", from_deriver=True),
            launch=launch,
        ),
    )
    await _until(derived.parent.id, lambda: len(_runs(derived.parent.id)) == 2)
    await _settle(child_id, derived.parent.id)
    assert [run.status for run in _runs(child_id)] == ["failed", "completed"]
    assert _runs(child_id)[-1].final_output == "child done"
    # 派生方读到的历史里先是那份「已暂停」，最新的是最终汇报。
    *_, final = derived.model.parent_reports
    assert 'report="final" status="completed"' in final and "child done" in final


@pytest.mark.parametrize(
    ("advances", "work_comes_back", "resumes", "ending"),
    [
        (False, False, True, "final"),
        (False, False, False, "final"),
        (False, True, True, "interim"),
        (False, True, False, "paused"),
        (True, False, True, "interim"),
    ],
)
def test_the_report_ending_asks_the_budget_whether_it_resumes(monkeypatch, advances, work_comes_back, resumes, ending):
    """三态结局由三个事实推出：它自己此刻会不会再推进（队列里有会让它再跑的消息）、还有没有会回来的工作
    （``OutstandingWork``）、回来时会不会自己接着跑（``AutoRunBudget``：上一个 Run 失败或连续自动 Run 到上限即不会）。"""
    from types import SimpleNamespace

    from app.core.orchestration import outstanding_work, reporting
    from app.core.workflow.auto_run_budget import AutoRunBudget

    sessions = SimpleNamespace(require_current_run=lambda _id: None)
    monkeypatch.setattr(outstanding_work.service_depends, "get_session_service", lambda: sessions)
    monkeypatch.setattr(
        reporting.OutstandingWork, "_advancing", staticmethod(lambda _id, *, active, pending: advances)
    )
    monkeypatch.setattr(reporting.OutstandingWork, "exists", classmethod(lambda _cls, _id: work_comes_back))
    monkeypatch.setattr(AutoRunBudget, "read", classmethod(lambda _cls, _id: AutoRunBudget(exhausted=not resumes)))
    assert reporting.DerivedReport._ending(7) == ending
