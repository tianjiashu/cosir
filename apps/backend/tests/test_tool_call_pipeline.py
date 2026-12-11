"""工具批次的边界：解析、执行、挂起判定和 canonical 结果投影。"""

import asyncio
from types import SimpleNamespace

import pytest

from app.core.llm_provider.openai.openai_messages import assistant_message
from app.core.tool.execute import tool_executor as tool_executor_module
from app.core.tool.schemas import AwaitMessages, ToolCall, ToolObservation
from app.core.workflow.cancel.stop_cause import StopPhase
from app.core.workflow.execution_state.react_execution_state import ReactExecutionState
from app.core.workflow.execution_state.react_route import ReactRoute
from app.core.workflow.execution_state.run_mailbox import RunMailbox
from app.core.workflow.execution_state.tool_batch import ToolBatch
from app.core.workflow.message_queue.session_message import (
    BackgroundResultBody,
    NoticeBody,
    RunLaunch,
    SessionMessage,
    UserInputBody,
)
from app.core.workflow.nodes import model_stream_state_machine as streaming
from app.core.workflow.nodes import observation_node, prepare_input_node, tools_node
from app.core.workflow.nodes import tool_observation_projection as projection
from app.core.workflow.nodes.node_outcome import RunStopped
from app.core.workflow.user_decision import decision_expiry
from app.models.message_context.message_metadata.user_message_metadata import UserInputPresentation
from app.models.run.run_status import RunTransition
from app.models.session.session_extra import SessionExtra
from tests.model_fixtures import sdk_completion
from tests.runtime_context_stub import install_runtime_singletons, run_batch, runtime_stub
from tests.tool_executor_fakes import emit_running

# prepare_input 用替身上下文：每步的配置对账另有专门测试。
pytestmark = pytest.mark.usefixtures("skip_request_reconcile")


def _raw(call_id: str = "call-1", arguments: str = "{}") -> dict:
    return {
        "id": call_id,
        "type": "function",
        "function": {"name": "read_file", "arguments": arguments},
    }


def _state(batch: ToolBatch | None = None) -> ReactExecutionState:
    return ReactExecutionState(
        step_count=1,
        next_node=ReactRoute.TOOLS,
        batch=batch or ToolBatch(),
    )


def test_assistant_message_filters_identity_only() -> None:
    calls = [
        _raw("valid"),
        _raw(""),
        {**_raw("ghost"), "function": {"name": "ghost_tool", "arguments": "{}"}},
        _raw("valid", '{"path":'),
    ]
    message = sdk_completion(tool_calls=calls).choices[0].message
    projected = assistant_message(message)
    assert [call["id"] for call in projected["tool_calls"]] == ["valid", "ghost", "valid"]
    assert projected["tool_calls"][2]["function"]["arguments"] == '{"path":'


def test_streaming_preview_includes_denied_registered_tool(monkeypatch) -> None:
    events = []
    runtime = SimpleNamespace(
        tool_definitions={
            "read_file": SimpleNamespace(name="read_file", display=None),
            "write_file": SimpleNamespace(name="write_file", display=None),
        },
    )
    install_runtime_singletons(runtime)
    monkeypatch.setattr(streaming, "emit", events.append)
    parts = streaming.ModelStreamStateMachine(session_id=1, run_id=2, step_id="step-1")

    parts.tool_call(
        [
            {"id": call_id, "type": "function", "function": {"name": name, "arguments": ""}}
            for call_id, name in [("visible", "read_file"), ("denied", "write_file")]
        ]
    )
    assert [event.tool_call_id for event in events] == ["visible", "denied"]


def test_tools_node_passes_raw_arguments_and_records_observations(monkeypatch) -> None:
    received = []

    def run_call(_rc, call, _step_id, _loop, _admitted, _visible, _batch, _budget, _turn, _approved):
        received.append(call)
        return ToolObservation(
            tool_name="read_file", status="success", tool_call_id="call-1", content="ok"
        )

    runtime = runtime_stub(
        session=SimpleNamespace(id=3, extra=SessionExtra()),
        run=SimpleNamespace(id=4, session_id=3, terminal_permission_mode="request_approval"),
        tool_definitions={"read_file": SimpleNamespace(name="read_file", user_decision=False)},
    )
    batch = ToolBatch(
        calls=[_raw(arguments='{"path":"a.py"}')],
    )
    monkeypatch.setattr(tools_node, "_runtime_context", lambda: runtime)
    monkeypatch.setattr(
        tools_node, "_message_context", lambda: SimpleNamespace(visible_result_facts=tuple, current_turn=1)
    )
    install_runtime_singletons(runtime)
    monkeypatch.setattr(tools_node, "_execute_call", run_call)
    patch = asyncio.run(tools_node._tools_node(_state(batch)))

    assert len(received) == 1
    assert received[0].arguments == '{"path":"a.py"}'
    assert patch["batch"].observations[0].tool_call_id == "call-1"
    assert patch["batch"].suspends() is False
    # 观察只写进批次副本，调用原样交给 observe 结算。
    assert patch["batch"].calls == batch.calls
    assert batch.observations == []
    assert patch["next_node"] is ReactRoute.OBSERVE


def test_tools_node_hands_banned_registered_call_to_batch(monkeypatch) -> None:
    """tools 节点把注册调用交给执行器，由门禁拒绝本轮禁用工具。"""
    received = []

    def run_call(_rc, call, _step_id, _loop, _admitted, _visible, _batch, _budget, _turn, _approved):
        received.append(call)
        return ToolObservation(
            tool_name=call.tool_name, status="success", tool_call_id=call.call_id
        )

    banned = {**_raw("banned"), "function": {"name": "write_file", "arguments": "{}"}}
    runtime = runtime_stub(
        session=SimpleNamespace(id=3, extra=SessionExtra()),
        run=SimpleNamespace(id=4, session_id=3, terminal_permission_mode="request_approval"),
        tool_definitions={
            "read_file": SimpleNamespace(name="read_file", user_decision=False),
            "write_file": SimpleNamespace(name="write_file", user_decision=False),
        },
    )
    batch = ToolBatch(
        calls=[_raw("visible"), banned],
    )
    monkeypatch.setattr(tools_node, "_runtime_context", lambda: runtime)
    monkeypatch.setattr(
        tools_node, "_message_context", lambda: SimpleNamespace(visible_result_facts=tuple, current_turn=1)
    )
    install_runtime_singletons(runtime)
    monkeypatch.setattr(tools_node, "_execute_call", run_call)

    asyncio.run(tools_node._tools_node(_state(batch)))

    assert [call.call_id for call in received] == ["visible", "banned"]


class _StartingExecutor:
    """执行器替身：记录收到的调用，并像真实执行器一样在「handler 运行前」自行发出 running。"""

    def __init__(self, order: list[str]) -> None:
        self.order = order
        self.calls: list[ToolCall] = []

    def execute(self, call, execution_context, request_tools):
        self.calls.append(call)
        emit_running(call, execution_context)
        self.order.append(f"handler:{call.call_id}")
        return ToolObservation(
            tool_name=call.tool_name,
            status="success",
            tool_call_id=execution_context.tool_call_id,
            content="ok",
        )


def _batch_runtime(executor):
    return runtime_stub(
        session=SimpleNamespace(id=3, extra=SessionExtra()),
        run=SimpleNamespace(id=4, session_id=3, terminal_permission_mode="request_approval"),
        tool_definitions={
            "read_file": SimpleNamespace(name="read_file", user_decision=False),
            "write_file": SimpleNamespace(name="write_file", user_decision=False),
        },
        tool_executor=executor,
    )


def _tool_calls(raw_calls: list[dict]) -> list[ToolCall]:
    return [
        ToolCall(
            tool_name=raw["function"]["name"],
            arguments=raw["function"]["arguments"],
            call_id=raw["id"],
        )
        for raw in raw_calls
    ]


def test_tools_node_orders_executor_running_before_batch_terminal(monkeypatch) -> None:
    """每个调用先由执行器发 running，再由批次发布终态；不以 UI 记账过滤结果。"""
    order: list[str] = []
    events = []

    def record(event) -> None:
        events.append(event)
        order.append(f"{event.status}:{event.tool_call_id}")

    monkeypatch.setattr(tools_node, "emit", record)
    monkeypatch.setattr(tool_executor_module, "emit", record)
    raw_calls = [
        _raw("visible", '{"path":"a.py"}'),
        {**_raw("banned"), "function": {"name": "write_file", "arguments": "{}"}},
    ]
    executor = _StartingExecutor(order)
    runtime = _batch_runtime(executor)

    observations = asyncio.run(run_batch(runtime, _tool_calls(raw_calls)))

    assert [call.call_id for call in executor.calls] == ["visible", "banned"]
    assert [observation.tool_call_id for observation in observations] == ["visible", "banned"]
    # 替身对两个调用都发 running；真实门禁会直接拒绝 banned。批次均发布结果。
    assert order == [
        "running:visible",
        "handler:visible",
        "completed:visible",
        "running:banned",
        "handler:banned",
        "completed:banned",
    ]
    assert events[0].step_id == "step-1"


def test_tools_node_projects_only_terminal_when_executor_never_starts(monkeypatch) -> None:
    """执行器未发 running（门禁拒绝等）时批次入口只发终态；执行器异常收口为 failed。"""
    events = []
    monkeypatch.setattr(tools_node, "emit", events.append)

    class _Executor:
        def execute(self, call, execution_context, request_tools):
            if call.call_id == "denied":
                return ToolObservation(
                    tool_name=call.tool_name,
                    status="error",
                    content="error: Invalid tool arguments",
                    tool_call_id=call.call_id,
                )
            raise RuntimeError("boom")

    raw_calls = [_raw("denied"), _raw("broken")]
    runtime = _batch_runtime(_Executor())

    observations = asyncio.run(run_batch(runtime, _tool_calls(raw_calls)))

    assert [(event.tool_call_id, event.status) for event in events] == [
        ("denied", "failed"),
        ("broken", "failed"),
    ]
    assert observations[1].status == "error"
    assert observations[1].tool_call_id == "broken"


def test_any_suspending_call_marks_the_whole_batch(monkeypatch) -> None:
    """挂起由工具声明：同批其它调用照常执行与闭合，任一观察带 suspend 即整批挂起。"""

    def run_call(_rc, call, _step_id, _loop, _admitted, _visible, _batch, _budget, _turn, _approved):
        waiting = AwaitMessages() if call.call_id == "call-2" else None
        return ToolObservation(
            tool_name="read_file", status="success", tool_call_id=call.call_id, waiting=waiting
        )

    runtime = runtime_stub(
        session=SimpleNamespace(id=3, extra=SessionExtra()),
        run=SimpleNamespace(id=4, session_id=3, terminal_permission_mode="request_approval"),
    )
    monkeypatch.setattr(tools_node, "_runtime_context", lambda: runtime)
    monkeypatch.setattr(
        tools_node, "_message_context", lambda: SimpleNamespace(visible_result_facts=tuple, current_turn=1)
    )
    install_runtime_singletons(runtime)
    monkeypatch.setattr(tools_node, "_execute_call", run_call)

    patch = asyncio.run(
        tools_node._tools_node(_state(ToolBatch(calls=[_raw("call-1"), _raw("call-2")])))
    )

    assert [item.suspend for item in patch["batch"].observations] == [False, True]
    assert patch["batch"].suspends() is True


def _observation(call_id: str = "call-1", *, suspend: bool = False) -> ToolObservation:
    return ToolObservation(
        tool_name="review",
        status="success",
        tool_call_id=call_id,
        waiting=AwaitMessages() if suspend else None,
    )


@pytest.mark.parametrize("suspend", [False, True])
def test_observe_node_only_settles_and_keeps_batch(monkeypatch, suspend) -> None:
    """observe 只结算本批观察，不迁移 Run、不改批次；挂起请求留在批次里由 prepare_input 判定。"""
    settled: list[tuple[ToolBatch, str]] = []
    batch = ToolBatch(
        calls=[_raw()],
        observations=[_observation(suspend=suspend)],
    )
    monkeypatch.setattr(
        observation_node,
        "settle_observations",
        lambda settled_batch, *, step_id: settled.append((settled_batch, step_id)),
    )

    patch = observation_node._observe_node(_state(batch))

    assert settled == [(batch, "step-1")]
    assert batch.observations == [_observation(suspend=suspend)]
    assert patch == {"next_node": ReactRoute.PREPARE_INPUT, "wait_for_input": suspend}


def _gate_runtime(
    monkeypatch,
    *,
    cancelled=False,
    result_ids=(),
    notice_rows=(),
    local_notices=(),
    notice_kind="fork_handover",
):
    """prepare_input 关口用的最小运行时：记录状态迁移，并入消息与通知不落库。

    ``result_ids`` 是可唤醒的外部行（后台结论），``notice_rows`` 是外部队列里的通知行，
    ``local_notices`` 是执行内通知（没有行）。
    """
    transitions: list[tuple[int, RunTransition]] = []
    mailbox = RunMailbox()
    for message_id in result_ids:
        body = BackgroundResultBody(
            tool_call_id=f"call-{message_id}",
            tool_name="execute_terminal",
            tool_result="{}",
            ended_at="t",
        )
        mailbox.post(SessionMessage.of(body, message_id=message_id))
    for message_id, text in notice_rows:
        notice = NoticeBody(content=text, notice_kind=notice_kind)
        mailbox.post(SessionMessage.of(notice, message_id=message_id))
    for text in local_notices:
        mailbox.notify(NoticeBody(content=text, notice_kind="model_continuation"))
    runtime = SimpleNamespace(
        run=SimpleNamespace(id=4, session_id=3, terminal_permission_mode="request_approval"),
        session=SimpleNamespace(id=3, extra=SessionExtra()),
        mailbox=mailbox,
        is_cancelled=lambda: cancelled,
        cancel_end_reason=lambda: "user_cancelled",
    )
    monkeypatch.setattr(prepare_input_node, "_runtime_context", lambda: runtime)
    # 并入用户输入前的提问作废在 user_decision 里读运行时上下文。
    monkeypatch.setattr(decision_expiry, "_runtime_context", lambda: runtime)
    monkeypatch.setattr(
        prepare_input_node.service_depends,
        "get_run_ledger",
        lambda: SimpleNamespace(
            transition=lambda run_id, transition, **_k: transitions.append((run_id, transition))
            or SimpleNamespace(id=run_id)
        ),
    )
    drained: list[object] = []
    monkeypatch.setattr(
        prepare_input_node, "_write_message", lambda message, **_: drained.append(message) or True
    )
    monkeypatch.setattr(
        prepare_input_node,
        "_write_notices",
        lambda written: drained.append([(notice.id, notice.body.content) for notice in written]),
    )
    return transitions, drained


def _gate_state(*, suspend: bool, step_count: int = 1, step_limit: int = 10) -> ReactExecutionState:
    """上一批观察带 ``suspend`` 即为挂起请求（见 ``ToolBatch.suspends``）。"""
    return ReactExecutionState(
        step_count=step_count,
        step_limit=step_limit,
        next_node=ReactRoute.PREPARE_INPUT,
        wait_for_input=suspend,
    )


@pytest.mark.parametrize(
    "notices",
    [{}, {"local_notices": ("run notice",)}, {"notice_rows": ((5, "terminal ended"),)}],
)
def test_prepare_input_suspends_without_wakeable_messages(monkeypatch, notices) -> None:
    """没有可唤醒消息时落定 suspended、结束驱动、什么都不写；普通通知不论来源都不挡挂起。"""
    transitions, drained = _gate_runtime(monkeypatch, **notices)

    patch = asyncio.run(prepare_input_node._prepare_input_node(_gate_state(suspend=True)))

    assert transitions == [(4, RunTransition.SUSPEND)]
    assert patch == {"batch": ToolBatch(), "next_node": ReactRoute.END, "wait_for_input": False}
    assert drained == []


def test_prepare_input_skips_suspend_when_external_message_waiting(monkeypatch) -> None:
    """挂起前已有外部可唤醒消息：不挂起，直接并入并进入模型。"""
    transitions, drained = _gate_runtime(
        monkeypatch,
        result_ids=(7,),
        notice_rows=((5, "terminal ended"),),
        local_notices=("run notice",),
    )

    patch = asyncio.run(prepare_input_node._prepare_input_node(_gate_state(suspend=True)))

    assert transitions == []
    # 两种来源的通知一次取光、按投递顺序合成一条先写，再写其余消息。
    [notices, message] = drained
    assert notices == [(5, "terminal ended"), (None, "run notice")]
    assert message.id == 7
    assert patch["next_node"] is ReactRoute.MODEL
    assert patch["batch"] == ToolBatch()


def test_prepare_input_does_not_suspend_past_a_notice_that_ends_the_wait(monkeypatch) -> None:
    """派生工作被停止的通知在挂起前一刻已到：挂起就再没有人来叫醒，所以直接继续、先写这条通知。"""
    transitions, drained = _gate_runtime(
        monkeypatch, notice_rows=((5, "child stopped"),), notice_kind="derived_session_stopped"
    )

    patch = asyncio.run(prepare_input_node._prepare_input_node(_gate_state(suspend=True)))

    assert transitions == []
    assert drained == [[(5, "child stopped")]]
    assert patch["next_node"] is ReactRoute.MODEL


def test_prepare_input_cancel_wins_over_suspend(monkeypatch) -> None:
    """工具要求等待时 Run 恰好被停：按取消落定，不挂起。"""
    transitions, drained = _gate_runtime(monkeypatch, cancelled=True)

    with pytest.raises(RunStopped):
        asyncio.run(prepare_input_node._prepare_input_node(_gate_state(suspend=True)))

    assert transitions == [(4, RunTransition.CANCEL)]
    assert drained == []


def test_prepare_input_suspend_wins_over_step_limit(monkeypatch) -> None:
    """Agent 在等消息时不按步数用完失败；唤醒后回到关口再检查上限。"""
    transitions, _ = _gate_runtime(monkeypatch)

    patch = asyncio.run(
        prepare_input_node._prepare_input_node(
            _gate_state(suspend=True, step_count=1, step_limit=1)
        )
    )

    assert transitions == [(4, RunTransition.SUSPEND)]
    assert patch == {"batch": ToolBatch(), "next_node": ReactRoute.END, "wait_for_input": False}


def test_malformed_json_reaches_executor_unparsed(monkeypatch) -> None:
    """tools 节点不解析参数：残缺 JSON 原样交给执行器，由准入门禁形成错误观察。"""
    called = []

    def run_call(_rc, call, _step_id, _loop, _admitted, _visible, _batch, _budget, _turn, _approved):
        called.append(call)
        return ToolObservation(
            tool_name=call.tool_name, status="success", tool_call_id=call.call_id
        )

    runtime = runtime_stub(
        session=SimpleNamespace(id=3, extra=SessionExtra()),
        run=SimpleNamespace(id=4, session_id=3, terminal_permission_mode="request_approval"),
        tool_definitions={"read_file": SimpleNamespace(name="read_file", user_decision=False)},
    )
    batch = ToolBatch(
        calls=[_raw(arguments='{"path":')],
    )
    monkeypatch.setattr(tools_node, "_runtime_context", lambda: runtime)
    monkeypatch.setattr(
        tools_node, "_message_context", lambda: SimpleNamespace(visible_result_facts=tuple, current_turn=1)
    )
    install_runtime_singletons(runtime)
    monkeypatch.setattr(tools_node, "_execute_call", run_call)

    asyncio.run(tools_node._tools_node(_state(batch)))

    assert [call.arguments for call in called] == ['{"path":']


def test_observation_persists_all_results_before_events(monkeypatch) -> None:
    order = []
    runtime = SimpleNamespace(
        run=SimpleNamespace(id=4, session_id=3, terminal_permission_mode="request_approval")
    )
    written_metadata = []

    def add_message(_message, *, metadata: object):
        order.append("persist")
        written_metadata.append(metadata)
        return "appended"

    monkeypatch.setattr(projection, "_runtime_context", lambda: runtime)

    install_runtime_singletons(runtime)
    monkeypatch.setattr(
        projection, "_message_context", lambda: SimpleNamespace(add_message=add_message)
    )
    monkeypatch.setattr(projection, "emit", lambda event: order.append(event.tool_call_id))

    def summary(call_id: str) -> ToolObservation:
        return ToolObservation(
            tool_name="read_file", status="success", content="ok", tool_call_id=call_id
        )

    batch = ToolBatch(
        observations=[summary("visible"), summary("hidden")],
    )
    projection.settle_observations(batch, step_id="step-1")

    assert order == ["persist", "visible", "persist", "hidden"]
    assert [item.status for item in written_metadata] == ["completed", "completed"]


@pytest.mark.parametrize("arrives_during_call", [False, True])
def test_new_user_input_closes_remaining_calls_without_replaying_or_changing_run(
    monkeypatch, arrives_during_call
):
    runtime = runtime_stub()
    install_runtime_singletons(runtime)
    calls, events = [], []
    message = SessionMessage.of(
        UserInputBody(
            text="changed instruction",
            launch=RunLaunch(model_config_id="test/m1"),
            presentation=UserInputPresentation(text="changed instruction"),
        ),
        message_id=10,
    )

    def run_call(_rc, call, *_args):
        calls.append(call.call_id)
        runtime.mailbox.post(message)
        return ToolObservation(
            tool_name="read_file",
            tool_call_id=call.call_id,
            status="success",
            content="actual result",
        )

    if not arrives_during_call:
        runtime.mailbox.post(message)
    monkeypatch.setattr(tools_node, "_runtime_context", lambda: runtime)
    monkeypatch.setattr(
        tools_node, "_message_context", lambda: SimpleNamespace(visible_result_facts=tuple, current_turn=1)
    )
    monkeypatch.setattr(tools_node, "_execute_call", run_call)
    monkeypatch.setattr(tools_node, "emit", events.append)
    patch = asyncio.run(
        tools_node._tools_node(
            _state(ToolBatch(calls=[_raw("first"), _raw("second"), _raw("third")]))
        )
    )
    observations = patch["batch"].observations
    assert calls == (["first"] if arrives_during_call else [])
    assert [o.tool_call_id for o in observations] == ["first", "second", "third"]
    assert [o.status for o in observations] == (
        ["success", "cancelled", "cancelled"] if arrives_during_call else ["cancelled"] * 3
    )
    assert all(StopPhase.NOT_STARTED.text in o.content for o in observations if o.status == "cancelled")
    assert runtime.mailbox.ordered() == [message]
    assert runtime.run.id == 2
    assert patch["next_node"] == ReactRoute.OBSERVE
    assert all(e.status == "cancelled" for e in events)


def test_background_notice_does_not_supersede_a_tool_batch(monkeypatch):
    runtime = runtime_stub()
    runtime.mailbox.notify(NoticeBody(content="background event", notice_kind="fork_handover"))
    calls = []

    def run_call(_rc, call, *_args):
        calls.append(call.call_id)
        return ToolObservation(tool_name="read_file", tool_call_id=call.call_id, status="success")

    monkeypatch.setattr(tools_node, "_runtime_context", lambda: runtime)
    monkeypatch.setattr(
        tools_node, "_message_context", lambda: SimpleNamespace(visible_result_facts=tuple, current_turn=1)
    )
    monkeypatch.setattr(tools_node, "_execute_call", run_call)
    asyncio.run(tools_node._tools_node(_state(ToolBatch(calls=[_raw("first"), _raw("second")]))))
    assert calls == ["first", "second"]
