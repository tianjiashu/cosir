"""session_stop 工具：停止一个自己派生的 Session，连带收回它交出去的工作。"""

from app.common.config.logging.logger import log
from app.core.orchestration.outstanding_work import OutstandingWork
from app.core.tool.results.tool_success import tool_success
from app.core.tool.schemas import (
    TOOL_SESSION_STOP,
    ToolDefinition,
    ToolExecutionContext,
    ToolObservation,
)
from app.core.tool.schemas.tool_grouping import TOOL_GROUP_CHILD_AGENT
from app.core.tool.session_management.addressing import find_stoppable_session
from app.core.tool.session_management.args.session_stop_args import SessionStopArgs
from app.core.tool.tool_base import HandlerBase
from app.models.run.run_status import ACTIVE_RUN_STATUSES
from app.service.depends import get_session_service
from app.session_runtime.session_runtime_space_registry import session_runtime_spaces


class SessionStopTool(HandlerBase):
    """以上游停止（``parent``）停下派生 Session，与撤销委派、撤回回合同一条路（``SessionActor.cancel``）。

    为什么是 ``parent`` 而不是 ``user``：Agent 停掉自己派生的 Session，意思是「这份结果我不要了」，它的后台
    命令与下级 Session 一并收回（``SessionRecall``）；它当前及更早的 Run 都不再汇报（含已写完成、还在收尾的，
    见 ``SessionActor.request_recall``），也不留通知，调用方自己知道停了它。

    只投递、不等待（与 HTTP 取消的 202 一致）：工具线程不能等对方的 Session 闸门，``request_recall`` 交给
    actor 的事件循环。空闲的会话下游仍有工作（后台命令、还在跑的下级会话）时照样收回——actor 空闲时只收回、
    不迁移 Run；Run 和下游都停了才什么也不做并明说，不假装停下了什么。判定与投递之间的竞争无害：actor 在闸门内
    重新判定，对已落定的 Run 取消是空操作。
    """

    name: str = TOOL_SESSION_STOP
    # 中文译文：停止你直接派生的一个会话：打断它当前的运行，并收回它启动的后台命令和它派生的会话（整棵下级一起
    # 停）。只在必要时用：它的结果你已经不需要了，或者它明显走偏、用 session_send 纠正也不管用。否则让它做完，或
    # 用 session_send 追加指示——停掉会丢掉它进行中的工作；用户正在直接对话的会话（session_list / session_read 会标出）
    # 交给用户。更深一层的会话只有它的派生方能停。不会回报给你；停止前
    # 已排队的消息不会自动接着跑，之后再用 session_send 发消息会开出新的运行。用 session_read 确认已停下。
    description: str = (
        "Stop a session you derived directly: interrupt its current run and recall the background "
        "commands and sessions it started (everything below it stops too). Use it only when necessary: "
        "you no longer need its result, or it is clearly going the wrong way and correcting it with "
        "session_send will not help. Otherwise let it finish or send it instructions; stopping throws "
        "away its work in progress. Leave a session the user is talking to directly (marked by "
        "session_list and session_read) to the user. Deeper sessions can be stopped only by their own "
        "deriver. It sends no report back. Messages queued before the stop do not run automatically; "
        "a later session_send starts a new run. Confirm with session_read."
    )
    args_model: type[SessionStopArgs] = SessionStopArgs
    group = TOOL_GROUP_CHILD_AGENT

    def execute(self, session_id: int, execution_context: ToolExecutionContext) -> ToolObservation:
        session = find_stoppable_session(self.name, session_id, execution_context)
        if isinstance(session, ToolObservation):
            return session
        run = get_session_service().require_current_run(session.id)
        display = {
            "kind": "agent-session-result",
            "operation": "stop",
            "session_id": session.id,
            "agent_name": session.title,
        }
        running = run is not None and run.status in ACTIVE_RUN_STATUSES
        if not running and not OutstandingWork.has_running_work(session.id):
            return tool_success(
                tool_name=self.name,
                content=f"session {session.id} is idle with nothing running below it; nothing to stop.",
                display_data=display,
            )
        session_runtime_spaces.get_or_create(session.id).actor.request_recall()
        log.info(
            "derived_session_stop_requested",
            extra={
                "msg": "Agent 请求停止自己派生的 Session",
                "data": {
                    "session_id": execution_context.session_id,
                    "run_id": execution_context.run_id,
                    "target_session_id": session.id,
                    "target_status": run.status if run is not None else None,
                },
            },
        )
        state = f"was {run.status}" if running else "was idle, with work still running below it"
        return tool_success(
            tool_name=self.name,
            content=(
                f"stop requested for session {session.id} ({state}); its background commands and "
                "derived sessions are recalled too. It will not report back."
            ),
            display_data=display,
        )

    def to_definition(self) -> ToolDefinition:
        return ToolDefinition(
            name=self.name,
            group=self.group,
            description=self.description,
            handler=self.execute,
            args_model=self.args_model,
            deferred=True,
        )


def build_session_stop_definition() -> ToolDefinition:
    """供工具注册表登记的 session_stop 定义。"""
    return SessionStopTool().to_definition()
