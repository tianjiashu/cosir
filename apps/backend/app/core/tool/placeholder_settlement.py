"""Run 之外结算还在等结果的占位行：撤销、用户取消、重启，以及没有活动 Run 时队列里的后台结论（设计文档「卡片状态」）。

占位行是卡片状态的事实源：后台占位以 ``pending`` 写入，结论并入时由 workflow 在 Run
内推到终态（见 ``tool_observation_projection.settle_background_placeholder``）；HITL 等待占位
在决定并入时推到 ``completed``（见 ``prepare_input``）。这里处理不在
Run 内发生的结算：写库后经 projector 投影，但只投影到已物化的 snapshot——重启收尾会扫过全部 Session，
不能为每个 Session 物化 space 与 actor；未物化的 snapshot 下次重建自会读到占位行的新状态。投影失败只
记录，理由相同。
"""

from __future__ import annotations

from collections.abc import Iterable
from typing import cast

from app.common.config.logging.logger import log
from app.core.events import ToolCallStatusChangedEvent
from app.core.events.event_sink import event_sink
from app.core.workflow.message_queue.message_bodies.background_result import BackgroundResultBody
from app.models.enums.tool_call_status import ToolCallEventStatus
from app.models.message_context.message_metadata.tool_message_metadata import ToolMessageMetadata
from app.models.message_context.session_context import SessionContextRecord
from app.models.run.run_status import ACTIVE_RUN_STATUSES
from app.service import depends as service_depends

# 取消原因（调用行照写）：区分「被谁结束」，状态本身都是 ``cancelled``。
USER_CANCELLED_REASON = "已取消"
RUN_STOPPED_REASON = "已停止"
INTERRUPTED_REASON = "已中断"


def cancel_placeholders(
    session_id: int | None,
    tool_call_ids: Iterable[str] | None,
    cancel_reason: str | None,
    *,
    exclude: frozenset[tuple[int, str]] = frozenset(),
    displays: dict[str, dict[str, object] | None] | None = None,
) -> dict[int, frozenset[str]]:
    """把还在等结果的占位结束为 ``cancelled``（撤销、停止、重启）；``cancel_reason`` 只说明被谁结束。

    见 :func:`settle_placeholders`。
    """
    return settle_placeholders(
        session_id, tool_call_ids, "cancelled", cancel_reason, exclude=exclude, displays=displays
    )


def settle_placeholders(
    session_id: int | None,
    tool_call_ids: Iterable[str] | None,
    status: ToolCallEventStatus,
    cancel_reason: str | None,
    *,
    exclude: frozenset[tuple[int, str]] = frozenset(),
    displays: dict[str, dict[str, object] | None] | None = None,
) -> dict[int, frozenset[str]]:
    """把还在等结果的占位（``pending`` 的后台占位与 HITL 等待占位）推到 ``status``，返回
    **被改写的占位按 Session 分组的调用 id**。已到终态的不动，之后并入时的结算因此是空操作。

    ``session_id`` 为 ``None`` 时跨全部 Session（重启）；``tool_call_ids`` 为 ``None`` 时不按调用过滤；
    ``exclude`` 里的调用不动（结论已在队列里，占位归那条结论结算）。
    ``displays`` 按调用 ID 提供执行器最终部分结果，只写回原占位 metadata，不投递消息。
    重启收尾据此给这些 Session 投重启通知，并让通知带上它结束的调用（原地结算的占位，结局只在那条通知里，
    见 ``NoticeBody.tool_call_ids``）。
    同步写库，调用方放在工作线程。
    """

    ids = None if tool_call_ids is None else frozenset(tool_call_ids)
    if ids is not None and not ids:
        return {}
    settled = service_depends.get_session_context_service().settle_placeholders(
        session_id, ids, status, cancel_reason, exclude=exclude, displays=displays
    )
    publish_settled(settled)
    if settled:
        log.info(
            "background_placeholders_settled",
            extra={
                "msg": "后台占位行已结算",
                "data": {"session_id": session_id, "status": status, "count": len(settled)},
            },
        )
    grouped: dict[int, set[str]] = {}
    for record in settled:
        grouped.setdefault(record.session_id, set()).add(str(record.message.get("tool_call_id")))
    return {session_id: frozenset(calls) for session_id, calls in grouped.items()}


def settle_queued_results(session_id: int) -> None:
    """守住「没有活动 Run 时，队列里每条结论的卡片都已按结论结算」：有活动 Run 时直接返回，否则按结论本身
    （终态、错误、最终输出与结束时间，见 ``BackgroundResultBody.settled_placeholder``）结算它们的占位。

    有活动 Run 时卡片归那个 Run 的上下文工作副本，随结论并入结算；但并入要等它下一次请求模型之前，Run
    在那之前被停止、失败或已完成时结论会被扣在队列里（自动续跑额度），卡片不能一直「收尾中」。所以在
    进入「没有活动 Run」的每个时刻调用：结论入队之后（``command_results``）、Run 落到终态
    （``SessionActor._run_settled``）、重启收尾之后（``RecoverService``）。先入队再调用：Run 恰在入队前后
    落定时，两处至少有一处看得到这条结论。之后并入时占位已不是 ``pending``，不再结算。同步写库，调用方
    放在工作线程。
    """
    current = service_depends.get_session_service().require_current_run(session_id)
    if current is not None and current.status in ACTIVE_RUN_STATUSES:
        return
    results = {
        body.tool_call_id: body
        for message in service_depends.get_session_message_queue().pending_nowait(session_id)
        if isinstance(body := message.body, BackgroundResultBody)
    }
    if not results:
        return
    settled = service_depends.get_session_context_service().settle_by_results(session_id, results)
    publish_settled(settled)
    if settled:
        log.info(
            "queued_results_settled",
            extra={
                "msg": "没有活动 Run，按队列里的结论结算后台占位",
                "data": {"session_id": session_id, "tool_call_ids": [str(r.message.get("tool_call_id")) for r in settled]},
            },
        )


def publish_settled(settled: Iterable[SessionContextRecord]) -> None:
    """把 Run 之外结算的占位投影到已物化的 snapshot；未物化的下次重建自会读到（见模块说明）。

    本模块的 ``cancel_placeholders`` 与等用户回应的决定的作废（``decision_expiry``）共用。
    """
    from app.session_runtime.session_runtime_space_registry import session_runtime_spaces

    sink = event_sink()
    for record in settled:
        tool_call_id = str(record.message.get("tool_call_id"))
        space = session_runtime_spaces.get(record.session_id)
        if space is None or not space.has_snapshot():
            continue
        # 投影失败由 sink 端口记录后吞掉；工作副本被丢弃时下次重建读到结算后的行。
        sink(
            ToolCallStatusChangedEvent(
                session_id=record.session_id,
                run_id=record.run_id,
                tool_call_id=tool_call_id,
                # 结算后的行已带新状态与提示（见 ``settle_placeholders``），按写入的事实投影。
                result=cast(ToolMessageMetadata, record.metadata),
            )
        )
