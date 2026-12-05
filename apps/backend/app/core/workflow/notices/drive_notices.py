"""驱动开始时推导的通知：Run 级（工具准入、未了结事项）与回合级（上一个 Run 怎么结束的）。

同一驱动里模型的上下文是连续的，只有新 Run、唤醒、恢复时它才可能记不清这些事，所以只在驱动开始时推导；
驱动中途开启的回合里，它们要么没变，要么是模型自己刚做的（中途会变的见 ``request_notices``）。

它们说的是可重推的状态，不是只发生一次的事件，所以不入队：每次驱动开始、
上下文重建之后（``begin_run``）从持久化事实与上下文现推，投进本次驱动的 mailbox，由 prepare_input
写入。比对基准都取自上下文里模型实际看到的通知，不取进程内记忆，因此重启、缓存卸载、撤回与分叉之后
推导仍然成立；撤回移出了某条通知，下一次驱动就重新推出它。通知分级见 ``NOTICE_LEVELS``。

推出的通知一旦写入就是 canonical 历史的固定行、后续请求前缀的一部分，不能改为「只注入本次请求、
不落库」。投进 mailbox 后还没写入 Run 就被取消属低概率情形：下一次驱动会照常再推一次。
"""

from __future__ import annotations

from typing import cast

from app.common.config.constant import Constant
from app.core.context.context_store import ContextStore
from app.core.context.runtime_message_context_manager import RuntimeMessageContextManager
from app.core.orchestration.outstanding_work import OutstandingWork
from app.core.orchestration.stop_policy import StopPolicy
from app.core.workflow.execution_state.runtime_context import RuntimeContext
from app.core.workflow.message_queue.message_bodies.notice import NoticeBody
from app.core.workflow.run_outcome_for_model import describe_run_end
from app.core.workflow.user_decision.incoming_decision_effects import IncomingDecisionEffects
from app.models.run.run_status import RunStatus

# 准入通知的固定前缀：通知文本会成为 canonical 历史的一行，前缀同时充当稳定标识。
_TOOL_NOTICE_PREFIX = "Tool availability notice:"
_OPEN_ITEMS_PREFIX = (
    "Open items notice: the following are still open. None of them needs action from you right "
    "now; handle what just arrived and do not lose track of them."
)
_OPEN_ITEMS_CLEARED = (
    "Open items notice: none of the items listed earlier are open anymore; do not wait for them."
)
_USER_STOPPED = "The user stopped your previous turn before it finished."
# 委派子会话的停止连同它交出去的工作一起收回（``StopPolicy``）。收回后工作已撤销、事后查不出有过哪些，
# 只能笼统说一句；照常运行的工作不在这里说，由紧随其后的未了结清单按类型列出。
_WORK_RECALLED = (
    "Background work and sessions you started were stopped too; their results will not arrive."
)
_RESUMED = "The user asked you to continue from where it stopped."


def drive_notices(rc: RuntimeContext, context: RuntimeMessageContextManager) -> list[NoticeBody]:
    """本次驱动开始时应投递的通知；调用方在 ``begin_run`` 之后调用（要读重建后的上下文）。"""
    notices = [
        _previous_run_ended(rc),
        _tool_availability(rc, context),
        _open_items(rc, context),
    ]
    return [notice for notice in notices if notice is not None]


def _previous_run_ended(rc: RuntimeContext) -> NoticeBody | None:
    """上一个 Run 被用户停下或失败、且那一回合模型仍看得到时，告诉它这一回合没做完、为什么。

    事实源是 ``preceding_run`` 的状态与结束原因：新 Run 看上一个 Run，恢复看本 Run 迁回 running 前的记录
    （两者 id 相同即恢复，补一句「用户让你接着做」）。用户停止时后台工作被收回才说（读停止规则
    ``StopPolicy.recalls_work``，不写死）；照常运行的由 :func:`_open_items` 按类型列出。
    不说的：上游停止（上游会自己交代）、让位（被取代的那次调用结果里已说明）、重启（有自己的重启
    通知）、被撤回的回合（模型看不到它，提起只会让它困惑）。
    """
    preceding = rc.preceding_run
    if preceding is None or preceding.end_reason in _EXPLAINED_ELSEWHERE:
        return None
    if _after_user_stop(rc):
        recalled = StopPolicy(rc.session).recalls_work("user")
        content = f"{_USER_STOPPED} {_WORK_RECALLED}" if recalled else _USER_STOPPED
    elif preceding.status == RunStatus.FAILED.value:
        content = f"Your previous run {describe_run_end(preceding.end_reason)}."
    else:
        return None
    if ContextStore().run_last_turn_withdrawn(rc.session.id, preceding.id):
        return None
    if preceding.id == rc.run.id:
        content = f"{content} {_RESUMED}"
    return NoticeBody(content=content, notice_kind="previous_run_ended")


def _after_user_stop(rc: RuntimeContext) -> bool:
    """这次驱动接在用户停止之后（新 Run 看上一个 Run，恢复看本 Run 停下时的记录）。"""
    preceding = rc.preceding_run
    return (
        preceding is not None
        and preceding.end_reason == Constant.Run.RUN_END_REASON_USER_CANCELLED
    )


_EXPLAINED_ELSEWHERE = frozenset(
    {
        Constant.Run.RUN_END_REASON_PARENT_CANCELLED,
        Constant.Run.RUN_END_REASON_YIELDED,
        Constant.Run.RUN_END_REASON_RUNTIME_RESTARTED,
    }
)


def _tool_availability(
    rc: RuntimeContext, context: RuntimeMessageContextManager
) -> NoticeBody | None:
    """本 Run 的工具准入与模型上次被告知的不同时说明；本 Run 已说过且没变时不重复。

    基准是上下文里最近一条准入通知记下的禁用集合。它出自本 Run（挂起后唤醒、恢复）且集合没变就不说；
    出自更早的 Run 或继承来的历史时，按 :func:`tool_availability_notice` 的规则说明（新 Run 的第一次
    驱动因此仍会提醒一次仍在禁用的工具）。
    """
    banned = rc.banned_tools
    latest = context.latest_notice("tool_availability")
    announced = None if latest is None else frozenset(cast(list[str], latest[1].banned_tools))
    if latest is not None and latest[0] == rc.run.id and announced == banned:
        return None
    content = tool_availability_notice(announced, banned)
    if content is None:
        return None
    return NoticeBody(content=content, notice_kind="tool_availability", banned_tools=sorted(banned))


def _open_items(rc: RuntimeContext, context: RuntimeMessageContextManager) -> NoticeBody | None:
    """这次驱动开始时还没了结的事与模型上次被告知的不同时说明；本 Run 已说过且没变时不重复。

    为什么要说：Agent 可以带着没了结的事被别的消息唤醒（提问还在等用户，后台结果先到了）。它只能
    靠翻很早之前那条工具结果记起「我还在等回答」，漏了就会重问或自顾自往下做。模型的最终输出拦
    不住（见 ``model_node`` 关于结束信号的实测），能做的只有在它开口前把情况说清楚；所以只在驱动
    开始时说，不在每一步说——驱动内新起的后台命令、新问的问题是它自己刚做的。

    清单是三处事实的投影，这里不拥有任何状态：等用户决定的调用（提问，取自上下文里的等待
    占位）、仍在跑的后台命令、仍在干活的派生 Session。这次并入就会结束的等待不算（回答已在
    mailbox 里，或用户发了新消息让提问作废——后者另有「提问未被回答」的通知）。后台命令与派生 Session
    只有标签可比：同名的再来一次不会重新提醒，可接受。

    基准与准入通知同一做法：上下文里最近一条本类通知出自本 Run 且清单相同就不说；出自更早的 Run
    或清单变了就说，防止模型在长对话里遗忘。接在用户停止之后也照说：停止通知不再笼统地说「后台工作
    还在跑」，同一 Run 里恢复时只有这份清单告诉模型停止没带走哪些。
    清单变空时说一次、之后不再说：多数事项了结时各有自己的消息，但分叉复制来的历史里列着的事项
    在分支里根本不存在、永远等不到那条消息，不撤回旧清单，模型会一直以为它们还开着。
    """
    session_id = rc.session.id
    effects = IncomingDecisionEffects.of(rc.mailbox.ordered())
    awaiting = [
        (call_id, tool_name)
        for call_id, tool_name in context.awaiting_decision_calls()
        if effects.still_awaiting(call_id)
    ]
    work = OutstandingWork.of(session_id)
    commands = list(work.commands)
    derived = [session.title for session in work.sessions]
    items = sorted(
        [f"decision:{call_id}" for call_id, _ in awaiting]
        + [f"command:{label}" for label in commands]
        + [f"session:{title}" for title in derived]
    )
    latest = context.latest_notice("open_items")
    if not items:
        if latest is None or not latest[1].open_items:
            return None
        return NoticeBody(content=_OPEN_ITEMS_CLEARED, notice_kind="open_items", open_items=[])
    if (
        latest is not None
        and latest[0] == rc.run.id
        and latest[1].open_items == items
        and not _after_user_stop(rc)
    ):
        return None
    lines = [_OPEN_ITEMS_PREFIX]
    if awaiting:
        calls = ", ".join(
            f"{tool_name} (tool_call_id={call_id})" for call_id, tool_name in awaiting
        )
        lines.append(
            f"- Awaiting the user: {calls}. Do not repeat these calls or assume their outcome; "
            "each result arrives as a separate message. You may end your turn while they are open."
        )
    if commands:
        lines.append(
            f"- Background commands still running: {', '.join(commands)}. "
            "Their results arrive on their own."
        )
    if derived:
        lines.append(
            f"- Derived sessions still working: {', '.join(derived)}. They report when they finish."
        )
    return NoticeBody(content="\n".join(lines), notice_kind="open_items", open_items=items)


def tool_availability_notice(
    announced: frozenset[str] | None, banned: frozenset[str]
) -> str | None:
    """返回应投递的工具准入通知文本；``None`` 表示无需通知。

    ``announced`` 是上次已告知模型的禁用集合，``banned`` 是本 Run 的禁用工具名（Session 类型规则与
    派生深度，只含该 Session 手里有的工具）。文本标明 ``for this session``，让模型读到「这个 Session
    不能派生」，而不是笼统的「这次禁用、下次也许可用」；集合仍可能跨 Run 变化（派生深度上限按 Run
    现读配置）。工具名一律排序，避免同一集合跨进程产生不同文本（前缀缓存）。

    只报禁用、不枚举可用：可用集合由 Session 固化的 schema 与系统提示词的工具目录表达，在通知里再列
    一遍既拉长这段 canonical 历史，又会紧跟在禁用清单后面被读成「这些都被禁用」。

    - 全部可用且模型从没被告知过禁用（``announced`` 为 ``None`` 或空）：不通知——可用集合 schema 已表达。
    - ``announced`` 为 ``None`` 且有禁用：完整说明。
    - 集合有变化：说明新禁用 / 恢复的工具，并附当前禁用清单，使单条通知自洽。
    - 未变化但仍有禁用：简短提醒，防止模型在长对话里遗忘。
    """

    if announced is None:
        if not banned:
            return None
        return f"{_TOOL_NOTICE_PREFIX} disabled ({_disabled(banned)})."
    if banned == announced:
        if not banned:
            return None
        return f"{_TOOL_NOTICE_PREFIX} still disabled ({_disabled(banned)})."
    changes = []
    if newly_banned := banned - announced:
        changes.append(f"newly disabled: {_names(newly_banned)}")
    if re_enabled := announced - banned:
        changes.append(f"re-enabled: {_names(re_enabled)}")
    current = (
        "all tools are available now" if not banned else f"currently disabled ({_disabled(banned)})"
    )
    return f"{_TOOL_NOTICE_PREFIX} changed since last round ({'; '.join(changes)}); {current}."


def _disabled(banned: frozenset[str]) -> str:
    """当前禁用清单：``for this session: …``。"""

    return f"for this session: {_names(banned)}"


def _names(tools: frozenset[str]) -> str:
    """工具名排序后逗号分隔：同一集合跨进程生成同一文本，保住前缀缓存。"""

    return ", ".join(sorted(tools))
