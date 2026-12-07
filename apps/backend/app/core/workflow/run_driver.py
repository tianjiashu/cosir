"""驱动一次 Conversation Run：对话场景的装配方，也是 Run 失败的唯一异常边界。

Session 的 ``SessionActor`` 决定「什么时候跑」，:class:`RunDriver` 负责「怎么跑一次」：读取 Run、Session
与工作区，合成本次 Run 的 Agent 运行时配置，把 Run / Session 级事实（Session 运行空间，以及 Transport
projector 的事件回调）装进 ``RuntimeContext``，再交给 core 的 ``ReactLikeWorkflow``。进程级单例
（Run 状态写入、外部消息队列、工具系统）由 workflow 节点直接取用，不经这里转手；事件回调必须
由这里注入，因为 core 不依赖 Assistant Transport。Run 生命周期与持久进度由领域服务维护，模型
上下文归 Session。
"""

from __future__ import annotations

import asyncio

from app.common.config.constant import Constant
from app.common.config.logging.logger import log
from app.core.context.tool_call_closure import ContextProtocolError
from app.core.events import ToolCallStatusChangedEvent
from app.core.events.event_sink import event_sink
from app.core.llm_provider.model_factory import classify_model_failure
from app.core.llm_provider.model_failure import extract_model_response_message
from app.core.tool.placeholder_settlement import INTERRUPTED_REASON, cancel_placeholders
from app.core.workflow.cancel.tool_call_cancellation_registry import tool_call_cancellation_registry
from app.core.workflow.execution_state.runtime_context import RuntimeContext
from app.core.workflow.run_failure import WorkflowRunFailure, run_failure_message
from app.models.message_context.message_metadata.tool_message_metadata import ToolMessageMetadata
from app.models.run.run_record import RunRecord
from app.models.run.run_status import RunTransition
from app.service.depends import (
    get_run_ledger,
    get_session_context_service,
)
from app.service.session.session_scratch import ensure_session_scratch


class RunDriver:
    """单个 Run 的驱动方：一次构造对应一次驱动，实例不跨 Run 复用。

    运行期依赖在此装配，驱动步骤各占一个方法，失败落定复用同一份实例状态。本次执行的其余事实
    （Session、工作区、Agent 配置、模型 client、mailbox 与事件回调）由 ``RuntimeContext.for_run`` 只凭 Run 装配。
    """

    def __init__(self) -> None:
        from app.core.workflow.workflow import ReactLikeWorkflow

        self._ledger = get_run_ledger()
        self._workflow = ReactLikeWorkflow()

    async def drive(self, run: RunRecord, preceding_run: RunRecord | None) -> None:
        """驱动一次 Run：装配运行上下文 → 驱动 workflow，异常在此落定。

        ``preceding_run`` 是这次驱动之前 Session 的当前 Run（见 ``RuntimeContext.preceding_run``），由
        调度方给出，只用于推导驱动开始时的通知。

        正常终态由 workflow 节点落定。任何 ``Exception``（含装配期）在这里分类并落定 failed，再把
        仍未收束的工具调用批量收束；Run 已落终态时条件迁移落空，不覆盖既有终态。落定自身失败
        时先记录再上浮。

        ``CancelledError``（进程关闭）照常上浮：关闭不调度后续 Run，遗留 running Run 由下次
        启动收敛。

        副作用:
            结束前回收本 Run 遗留的工具级取消信号（Session 级信号归调度方的释放边界）。
        """

        # 临时目录在驱动开始前建好：终端第一条命令就可能 cd 进去，写类文件工具也只认已存在的目录。建不出来
        # 只记日志、不让 Run 失败（见 ``session_scratch``）。
        await asyncio.to_thread(ensure_session_scratch, run.session_id)
        try:
            rc = await asyncio.to_thread(RuntimeContext.for_run, run, preceding_run)
            await self._workflow.run(rc)

        except Exception as exc:  # noqa: BLE001 —— Run 失败的唯一异常边界，_settle_failure 记录并落定
            if await asyncio.to_thread(self._settle_failure, run, exc):
                await asyncio.to_thread(self._close_tool_calls, run)
        finally:
            # 兜底回收「点名了已结束的工具调用」这类不会再被消费的工具级信号。
            tool_call_cancellation_registry.clear_session(run.session_id)

    def _settle_failure(self, run: RunRecord, exc: Exception) -> bool:
        """把异常归类成失败 code 并落定 failed，返回本次是否真的落定了。

        落定自身失败（如数据库不可用）时先记录再上浮：后台 task 无人 await，只有这条结构化日志能
        留下「Run 仍停在 running」的 run 级事实，遗留的 running 由下次启动收敛。
        """

        failure_code = self._failure_code_for(exc)
        try:
            failed = self._ledger.transition(
                run.id,
                RunTransition.FAIL,
                end_reason=failure_code,
                final_output=run_failure_message(failure_code),
                error_message=(
                    exc.vendor_message
                    if isinstance(exc, WorkflowRunFailure)
                    else extract_model_response_message(exc)
                ),
            )
        except Exception:
            log.exception(
                "run_settlement_failed",
                extra={
                    "msg": f"Run 落定 failed 自身失败，失败 code: {failure_code}",
                    "data": {
                        "session_id": run.session_id,
                        "run_id": run.id,
                        "failure_code": failure_code,
                    },
                },
                exc_info=True,
            )
            raise
        log.exception(
            "session_failed",
            extra={
                "msg": f"run 执行失败，失败 code: {failure_code}，错误类型: {type(exc).__name__}",
                "data": {
                    "session_id": run.session_id,
                    "run_id": run.id,
                    "failure_code": failure_code,
                    "error_type": type(exc).__name__,
                },
            },
            exc_info=exc,
        )
        return failed is not None

    def _close_tool_calls(self, run: RunRecord) -> None:
        """失败打断了工具执行：把没有结果的调用写成事实，再投影。

        等待用户决定的 ``pending`` 占位已经是调用结果，不属于缺结果的调用；它的作废与通知归驱动释放后
        的 ``SessionActor._expire_decisions``，不能在这里仅改投影、留下仍可提交决定的持久等待。
        这里为本 Run 缺结果的调用补中断占位，并按持久状态兜底结算
        Session 中仍为 ``running`` 的占位；这不表示决定要重放工具，当前决定并入直接结算为 ``completed``。
        配对依据损坏时不补结果行，保留事实，这些调用的快照要到下次重建才收敛；``running`` 占位的
        收尾不依赖配对，照常进行。同步写库，调用方放在工作线程。
        """
        context = get_session_context_service()
        repaired: list[str] = []
        try:
            repaired = context.close_unclosed_tool_calls_for_run(run.session_id, run.id)
        except ContextProtocolError as error:
            log.exception(
                "run_failure_context_protocol_invalid",
                extra={
                    "msg": "上下文配对依据不完整，未闭合调用留待重建收敛",
                    "data": {"session_id": run.session_id, "run_id": run.id, **error.log_data()},
                },
            )
        sink = event_sink()
        for tool_call_id in repaired:
            sink(
                ToolCallStatusChangedEvent(
                    session_id=run.session_id,
                    run_id=run.id,
                    tool_call_id=tool_call_id,
                    result=ToolMessageMetadata(status="cancelled"),
                )
            )
        cancel_placeholders(
            run.session_id, context.claimed_decisions(run.session_id), INTERRUPTED_REASON
        )

    @staticmethod
    def _failure_code_for(exc: BaseException) -> str:
        """把异常归类为 Run 失败 code。

        上下文完整性错误用本地 code，不归因于模型服务；``WorkflowRunFailure`` 已自带 code，不二次
        猜测；其余交给模型失败分类器，分类不出时回退中性 code，避免把普通执行错误误报成模型问题。
        """

        if isinstance(exc, ContextProtocolError):
            return Constant.Run.RUN_FAILURE_CODE_CONTEXT_PROTOCOL_INVALID
        if isinstance(exc, WorkflowRunFailure):
            return exc.failure_code
        kind = classify_model_failure(exc)
        return Constant.Run.RUN_FAILURE_CODE_GRAPH_FAILED if kind is None else kind.value
