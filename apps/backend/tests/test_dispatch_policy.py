"""调度规则逐条覆盖：推进判定（``Action.decide``）、待处理消息的挑选（``PendingMessages``）与发送的
并入时机（``SessionActor._send_delivery``）；纯规则，不依赖执行器与数据库。

规则：有消息就处理（系统通知例外）。只看新到达的消息决定是否推进，残留消息随推进一并投递。
"""

from datetime import datetime

import pytest

from app.core.session_actor import SessionActor
from app.core.workflow.auto_run_budget import AutoRunBudget
from app.core.workflow.dispatch_policy import Action, Deliver, Phase, StartRun, Stay, Wake
from app.core.workflow.message_queue.message_bodies.notice import NoticeKind
from app.core.workflow.message_queue.pending_messages import PendingMessages
from app.core.workflow.message_queue.session_message import (
    AgentMessageBody,
    BackgroundResultBody,
    DecisionBody,
    Delivery,
    NoticeBody,
    RunLaunch,
    SessionMessage,
    UserInputBody,
)
from app.models.message_context.conversation_input import InputOrigin, MessageSource
from app.models.message_context.message_metadata.user_message_metadata import UserInputPresentation
from app.models.run.run_opener import RunOpener
from app.models.run.run_record import RunRecord
from app.models.run.run_status import RunStatus

_LAUNCH = RunLaunch(model_config_id="test/m1")
_OTHER = RunLaunch(model_config_id="test/m2")
_AVAILABLE = frozenset({"test/m1", "test/m2"})


def _run(status: str, launch: RunLaunch = _LAUNCH) -> RunRecord:
    now = datetime.now()
    return RunRecord(
        id=10,
        session_id=1,
        status=status,
        created_at=now,
        updated_at=now,
        agent_id=launch.agent_id,
        model_config_id=launch.model_config_id,
        reasoning_effort=launch.reasoning_effort,
    )


def _user(
    message_id: int, launch: RunLaunch = _LAUNCH, delivery: Delivery = "immediate"
) -> SessionMessage:
    body = UserInputBody(text="hi", launch=launch, presentation=UserInputPresentation(text="hi"))
    return SessionMessage.of(body, delivery=delivery, message_id=message_id)


def _notice(message_id: int, kind: NoticeKind = "fork_handover") -> SessionMessage:
    return SessionMessage.of(NoticeBody(content="n", notice_kind=kind), message_id=message_id)


def _decision(message_id: int) -> SessionMessage:
    body = DecisionBody(tool_call_id="c1", tool_name="hitl_tool", decision="approve")
    return SessionMessage.of(body, message_id=message_id)


def _result(message_id: int) -> SessionMessage:
    return SessionMessage.of(
        BackgroundResultBody(
            ended_at="2026-01-01T00:01:00+00:00", tool_call_id="call-probe",
            tool_name="execute_terminal", tool_result="done",
        ),
        message_id=message_id,
    )


def _phase(current, driving) -> Phase:
    """与 ``SessionActor._phase`` 相同的判定。

    阶段规则归 actor，这里只是喂给 ``next_action`` 的脚手架。
    """

    if driving:
        return "driving"
    if current is not None and current.status == RunStatus.SUSPENDED:
        return "suspended"
    return "idle"


_OPEN = AutoRunBudget(exhausted=False)


def _next(current, driving, pending, fresh, available=_AVAILABLE, budget=_OPEN, *, owes_report=False):
    return Action.decide(
        _phase(current, driving),
        current,
        PendingMessages.of(pending),
        fresh,
        available,
        budget,
        owes_report=owes_report,
    )


@pytest.mark.parametrize("status", ["completed", "suspended"])
def test_executor_still_settling_receives_deliveries_not_a_new_run(status) -> None:
    """Run 已落定但执行者未释放：只投递，不新开、不唤醒——否则同一 Session 出现两个执行者。"""
    message = _user(1)
    assert _next(_run(status), True, [message], [message]) == Deliver([message])


def test_executor_receives_only_immediate_messages() -> None:
    pending = [_user(1), _user(2, _OTHER, "next_run"), _notice(3)]
    action = _next(_run("running"), True, pending, pending)
    assert action == Deliver([pending[0], pending[2]])


@pytest.mark.parametrize("status", ["completed", "cancelled", "failed"])
@pytest.mark.parametrize("make", [_user, _decision, _result])
def test_any_new_message_starts_a_run_after_any_terminal_status(status, make) -> None:
    """有消息就处理：取消、失败之后到达的后台结果与决定同样开出新 Run。"""
    message = make(1)
    action = _next(_run(status), False, [message], [message])
    assert isinstance(action, StartRun)


def test_single_call_cancellation_wakes_the_suspended_run_and_starts_one_only_when_a_report_is_owed():
    """后台工作属于 Session：回执唤醒挂起中的任意 Run（不论是谁登记的）。Session 空闲时，面向用户的会话不凭它
    开新 Run（用户刚停掉的工作），欠派生方汇报的委派子会话开 Run 收尾（``owed``）。"""
    receipt = SessionMessage.of(
        BackgroundResultBody(
            tool_call_id="bg",
            tool_name="terminal_command",
            tool_result="cancelled",
            ended_at="t",
            placeholder_status="cancelled",
        ),
        message_id=1,
    )
    assert _next(_run("suspended"), False, [receipt], [receipt]) == Wake()
    assert _next(_run("cancelled"), False, [receipt], [receipt]) == Stay()
    assert _next(_run("completed"), False, [receipt], [receipt]) == Stay()
    owed = _next(_run("completed"), False, [receipt], [receipt], owes_report=True)
    assert isinstance(owed, StartRun) and owed.input is None
    other = _run("suspended")
    other.id = 11
    assert _next(other, False, [receipt], [receipt]) == Wake()


def test_new_run_takes_the_launch_of_the_input_it_consumes() -> None:
    """排队消息一轮一条：新 Run 用最早那条排队输入自己的配置。"""
    pending = [_user(1, _OTHER, "next_run"), _user(2, _LAUNCH, "next_run")]
    action = _next(_run("completed", _LAUNCH), False, pending, pending[-1:])
    assert action == StartRun(_OTHER, pending[0], opened_by=RunOpener.USER)


def test_immediate_input_jumps_ahead_of_queued_inputs() -> None:
    """取消后留着排队消息时，新发送 / 立即发送的那条先跑。"""
    pending = [_user(1, _OTHER, "next_run"), _user(2, _LAUNCH, "immediate")]
    action = _next(_run("cancelled", _OTHER), False, pending, pending[-1:])
    assert action == StartRun(_LAUNCH, pending[1], opened_by=RunOpener.USER)
    assert PendingMessages.of(pending).for_new_run(pending[1]) == [pending[1]]


def test_new_run_without_user_input_inherits_the_current_run_launch() -> None:
    pending = [_result(1)]
    action = _next(_run("cancelled", _OTHER), False, pending, pending)
    assert action == StartRun(_OTHER, None)


def test_input_whose_model_was_deleted_does_not_block_a_later_input() -> None:
    """停止后留下的插话用的模型被删了：它开不了 Run，用户换模型发的新输入照样开出新 Run，旧的留在队列里。"""
    pending = [_user(1, _LAUNCH), _user(2, _OTHER)]
    action = _next(_run("cancelled"), False, pending, pending[-1:], frozenset({"test/m2"}))
    assert action == StartRun(_OTHER, pending[1], ("test/m1",), RunOpener.USER)


def test_only_inputs_whose_model_was_deleted_stay() -> None:
    """有输入但模型都删了：不动，也不退回继承当前 Run——那会开出一个没有输入开头的 Run。"""
    pending = [_user(1, _LAUNCH), _result(2)]
    action = _next(_run("cancelled", _OTHER), False, pending, pending, frozenset({"test/m2"}))
    assert action == Stay(("test/m1",))


def test_inherited_launch_whose_model_was_deleted_stays() -> None:
    action = _next(_run("cancelled"), False, [_result(1)], [_result(1)], frozenset())
    assert action == Stay(("test/m1",))


def test_no_launch_to_inherit_stays() -> None:
    action = _next(None, False, [_result(1)], [_result(1)])
    assert action == Stay()


@pytest.mark.parametrize("latest", [None, _run("completed"), _run("cancelled")])
def test_notices_alone_never_start_a_run(latest: RunRecord | None) -> None:
    action = _next(latest, False, [_notice(1)], [_notice(1)])
    assert action == Stay()


@pytest.mark.parametrize("kind", ["derived_session_stopped", "backend_restarted"])
def test_notices_that_end_a_wait_wake_only_an_active_run(kind: NoticeKind) -> None:
    """「等着的东西没了」的通知：挂起的 Run 可能正等着它，唤醒；Session 空闲时不为它开新 Run。"""
    notice = _notice(1, kind)
    assert _next(_run("suspended"), False, [notice], [notice]) == Wake()
    for latest in (None, _run("completed"), _run("cancelled")):
        assert _next(latest, False, [notice], [notice]) == Stay()


def test_a_restart_notice_never_starts_a_run_even_when_a_report_is_owed() -> None:
    """重启不为任何 Run 生成结论、不隐式重放：委派子会话空闲时收到重启通知也不开 Run（它不是 ``owed``）。"""
    notice = _notice(1, "backend_restarted")
    assert _next(_run("cancelled"), False, [notice], [notice], owes_report=True) == Stay()


def test_a_stop_notice_starts_a_run_only_when_a_report_is_owed() -> None:
    """下级被用户停掉的通知：委派子会话空闲时开 Run（它欠派生方一份最终汇报，不开就永远不汇报）；侧栏会话
    空闲时不开，挂起时两者都唤醒。"""
    notice = SessionMessage.of(NoticeBody(content="n", notice_kind="derived_session_stopped"), message_id=1)
    action = _next(_run("completed"), False, [notice], [notice], owes_report=True)
    assert isinstance(action, StartRun) and action.input is None
    assert _next(_run("completed"), False, [notice], [notice]) == Stay()
    assert _next(_run("suspended"), False, [notice], [notice]) == Wake()


def test_only_new_messages_trigger_leftovers_do_not() -> None:
    """残留消息（已判定过、尚未消费）不会再次触发推进。"""
    leftover = _user(1)
    action = _next(_run("cancelled"), False, [leftover], [])
    assert action == Stay()


@pytest.mark.parametrize("make", [_user, _decision, _result])
def test_suspended_run_wakes_on_new_wakeable_immediate_message(make) -> None:
    message = make(1)
    assert _next(_run("suspended"), False, [message], [message]) == Wake()


def test_suspended_run_ignores_notices_and_next_run_inputs() -> None:
    pending = [_notice(1), _user(2, delivery="next_run")]
    assert _next(_run("suspended"), False, pending, pending) == Stay()


def test_fresh_run_receives_one_user_input_resumed_run_only_immediate() -> None:
    """新 Run 接收全部非用户输入与一条用户输入；唤醒 / 续跑只接收 ``immediate``。"""
    pending = [_user(1, delivery="next_run"), _notice(2), _user(3, delivery="next_run"), _result(4)]
    messages = PendingMessages.of(pending)
    assert messages.for_new_run(messages.next_input(_AVAILABLE)) == [
        pending[0],
        pending[1],
        pending[3],
    ]
    assert messages.immediate() == [pending[1], pending[3]]


def _agent(message_id: int, launch: RunLaunch = _OTHER) -> SessionMessage:
    body = AgentMessageBody(
        text="do it", launch=launch, source=MessageSource(session_id=1, name="parent")
    )
    return SessionMessage.of(body, message_id=message_id)


def test_agent_message_starts_a_run_with_its_own_launch_without_a_current_run() -> None:
    """委派刚建的子 Session 没有 Run、无从继承：Agent 消息自带的配置开出第一个 Run。"""
    pending = [_agent(1)]
    action = Action.decide("idle", None, PendingMessages.of(pending), pending, _AVAILABLE, _OPEN, owes_report=False)
    assert action == StartRun(_OTHER, pending[0], opened_by=RunOpener.AGENT)


def test_one_input_opens_the_run_and_every_agent_message_rides_along() -> None:
    """一个新 Run 由一条输入开启；用户输入一个 Run 一条，Agent 消息全部一并收下——同时到达的 K 条汇报只开
    一个 Run。"""
    pending = [_agent(1), _agent(2), _notice(3), _agent(4)]
    assert PendingMessages.of(pending).next_input(_AVAILABLE) is pending[0]
    assert PendingMessages.of(pending).for_new_run(pending[0]) == pending


def test_a_user_input_opens_the_run_even_behind_an_earlier_report() -> None:
    """汇报先到、用户随后开口：由用户这句话开头，汇报随它并入同一个 Run，用户不用等下一个 Run。"""
    pending = [_agent(1), _user(2), _notice(3), _agent(4)]
    messages = PendingMessages.of(pending)
    assert messages.next_input(_AVAILABLE) is pending[1]
    assert messages.for_new_run(pending[1]) == pending
    action = Action.decide("idle", _run("completed"), messages, [pending[1]], _AVAILABLE, _OPEN, owes_report=False)
    assert action == StartRun(_LAUNCH, pending[1], opened_by=RunOpener.USER)


def test_a_queued_user_input_still_beats_an_immediate_report() -> None:
    """排队的用户输入（``next_run``）也排在汇报前面：有用户输入就由它开头。"""
    pending = [_agent(1), _user(2, delivery="next_run")]
    assert PendingMessages.of(pending).next_input(_AVAILABLE) is pending[1]


def test_a_report_opens_the_run_when_the_only_user_input_has_no_model() -> None:
    """用户输入的模型已删除、开不了 Run：不挡住汇报，汇报开头，用户输入留在队列里等用户改。"""
    pending = [_agent(1), _user(2, RunLaunch(model_config_id="gone/model"))]
    messages = PendingMessages.of(pending)
    assert messages.next_input(_AVAILABLE) is pending[0]
    assert messages.for_new_run(pending[0]) == [pending[0]]


@pytest.mark.parametrize(
    ("phase", "queue", "awaits", "expected"),
    [
        # 默认插话：任何阶段都立即处理（驱动中并入当前 Run，挂起时唤醒，空闲开新 Run）。
        ("idle", False, False, "immediate"),
        ("driving", False, False, "immediate"),
        ("suspended", False, False, "immediate"),
        # 要求排队：有活动 Run 才排到它结束后。
        ("idle", True, False, "immediate"),
        ("driving", True, False, "next_run"),
        ("suspended", True, False, "next_run"),
        # 挂着提问或审批：排到 Run 结束后会互相等死，仍立即处理（这句话就是回应）。
        ("suspended", True, True, "immediate"),
    ],
)
def test_send_delivery(phase, queue: bool, awaits: bool, expected: str) -> None:
    assert SessionActor._send_delivery(phase, queue=queue, awaits_user_reply=awaits) == expected


def _ran(opened_by: RunOpener, status: str = "completed", run_id: int = 10) -> RunRecord:
    return RunRecord(id=run_id, session_id=1, status=status, opened_by=opened_by)


def test_budget_counts_automatic_runs_since_the_principal_last_opened_one() -> None:
    """主人（用户、派生方）开出的 Run 重置额度；之后连续 LIMIT 个自动 Run 用完额度。"""
    limit = AutoRunBudget.LIMIT
    auto = [_ran(RunOpener.AGENT)] * (limit - 1)
    assert not AutoRunBudget.of([*auto, _ran(RunOpener.USER)]).exhausted
    assert AutoRunBudget.of([_ran(RunOpener.CONTINUATION), *auto]).exhausted
    assert not AutoRunBudget.of([*auto, _ran(RunOpener.DERIVER)]).exhausted
    assert not AutoRunBudget.of([]).exhausted


@pytest.mark.parametrize("status", ["cancelled", "failed"])
def test_budget_is_gone_after_a_stopped_or_failed_run(status) -> None:
    """上一个 Run 被停止或失败：只有主人能让会话再动（对照 Claude Code：被停止、失败后通知等下一回合）。"""
    assert AutoRunBudget.of([_ran(RunOpener.USER, status)]).exhausted


def test_exhausted_budget_holds_agent_messages_and_continuations() -> None:
    """额度用完：汇报、旁人的消息与无输入续跑都不开 Run，留在队列里。"""
    held = AutoRunBudget(exhausted=True)
    current = _run("cancelled")
    for pending in ([_agent(1)], [_result(1)]):
        assert _next(current, False, pending, pending, budget=held) == Stay(held=True)


def test_principal_input_opens_the_run_ahead_of_held_messages_and_takes_them_along() -> None:
    """额度用完时主人开口：先到的扣下消息不挡它，随这个 Run 一并并入。"""
    held = AutoRunBudget(exhausted=True)
    pending = [_agent(1), _result(2), _user(3)]
    action = _next(_run("cancelled"), False, pending, [pending[2]], budget=held)
    assert action == StartRun(_LAUNCH, pending[2], opened_by=RunOpener.USER)
    assert PendingMessages.of(pending).for_new_run(pending[2]) == pending


def test_deriver_messages_are_the_principal_of_a_delegated_session() -> None:
    body = UserInputBody.assignment(
        "追加", launch=_OTHER, origin=InputOrigin(session_id=1, name="parent", relation="delegated")
    )
    pending = [SessionMessage.of(body, message_id=1)]
    action = _next(_run("cancelled"), False, pending, pending, budget=AutoRunBudget(exhausted=True))
    assert action == StartRun(_OTHER, pending[0], opened_by=RunOpener.DERIVER)


def test_a_users_decision_is_the_principal_speaking() -> None:
    """用户回答提问、批准调用也是主人开口：额度用完时照样推进，开出的 Run 重置额度——否则点了「允许」却什么也不发生。"""
    pending = [_decision(1)]
    action = _next(_run("completed"), False, pending, pending, budget=AutoRunBudget(exhausted=True))
    assert action == StartRun(_LAUNCH, None, opened_by=RunOpener.DECISION)
    auto = [_ran(RunOpener.AGENT)] * (AutoRunBudget.LIMIT - 1)
    assert not AutoRunBudget.of([*auto, _ran(RunOpener.DECISION)]).exhausted


def test_exhausted_budget_never_borrows_a_stale_principal_input() -> None:
    """停止前排着的用户输入也不能被一条后台结论借机拉起：触发这次推进的必须是主人。"""
    held = AutoRunBudget(exhausted=True)
    pending = [_user(1, delivery="next_run"), _result(2)]
    assert _next(_run("cancelled"), False, pending, [pending[1]], budget=held) == Stay(held=True)


_GONE = RunLaunch(model_config_id="gone/model")


@pytest.mark.parametrize(
    "current",
    [None, _run("completed"), _run("cancelled"), _run("failed"), _run("completed", _OTHER)],
)
@pytest.mark.parametrize(
    "pending",
    [
        [_user(1)],
        [_user(1, _OTHER)],
        [_user(1, _OTHER, delivery="next_run")],
        [_agent(1)],
        [_agent(1, _LAUNCH)],
        [_agent(1), _user(2)],
        [_user(1, _GONE), _agent(2)],
        [_notice(1, "derived_session_stopped")],
        [_notice(1, "derived_session_stopped"), _user(2, _OTHER)],
        [_result(1)],
        [_result(1), _user(2, _OTHER, delivery="next_run")],
    ],
)
def test_a_run_changes_model_only_behind_the_input_it_consumes(current, pending) -> None:
    """换模型只发生在新 Run 消费一条带发起配置的输入时，没有输入的续跑沿用当前 Run 的配置；那条输入随新 Run
    投递、进模型时是 user 角色，所以换连接前上下文里一定隔着一条 user 消息。

    潜在缺陷：跨连接回放带不上推理状态，有的厂商（DeepSeek 思考模式）在工具调用进行中缺推理即 400
    （见 ``canonical_message`` 模块说明）。不带输入就换配置的 Run 会让这件事在真实会话里发生。
    """
    action = _next(current, False, pending, pending, owes_report=True)
    if not isinstance(action, StartRun):
        return
    inherited = RunLaunch.from_run(current) if current is not None else None
    if action.launch != inherited:
        assert action.input is not None
        assert action.launch == action.input.body.launch
        messages = PendingMessages.of(pending)
        assert action.input in messages.for_new_run(action.input)
        rendered, _metadata = action.input.body.render()
        assert rendered["role"] == "user"
