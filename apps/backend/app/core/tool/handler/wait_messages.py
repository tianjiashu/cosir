"""wait_messages 工具：Agent 主动挂起，等下游的结论以消息送达。

可等待的对象有两类：``execute_terminal`` 的后台命令（经端口 ``background_commands`` 问终端工具层），
以及本 Session 仍在活动的派生 Session（委派的子 Agent，见
``OutstandingWork``，逐层判定：自己答完、下游还在跑的也算）。都属于 Session，含更早 Run 开出的。

Agent 不必在答复前等：答复之后才到的结论会唤醒或开出新 Run，所以本工具只用于「需要结论才能继续」。
取代轮询式等待：调用当步闭合并带 ``suspend``，Run 随即挂起、不占执行者；每到一个结论（后台工作的
``<background_result>``、派生 Session 的 ``<agent_message report=...>``）或用户发来消息都会唤醒同一个
Run。是否继续等由模型决定（再次调用本工具）。

「可等」还包括已经到达、还没并入上下文的结论：转到后台的命令常在模型这一步生成期间结束，结论已进队列，
登记表里却没有它了。这时照常返回等待，由 prepare_input 见到可唤醒消息直接继续（还没投进 mailbox 的由
actor 的挂起后复查唤醒），模型下一步就读到结论；报「无可等待」会让卡片失败、模型以为结论丢了。真的什么
都没有时才返回错误、不挂起：挂起会无人唤醒，返回成功又会让模型以为自己在等。
"""


from app.core.orchestration.outstanding_work import OutstandingWork
from app.core.tool.handler.wait.wait_messages_args import WaitMessagesArgs
from app.core.tool.results.tool_error import tool_error
from app.core.tool.results.tool_success import tool_success
from app.core.tool.schemas import (
    TOOL_WAIT_MESSAGES,
    AwaitMessages,
    ToolDefinition,
    ToolExecutionContext,
    ToolObservation,
)
from app.core.tool.schemas.tool_grouping import TOOL_GROUP_CHILD_AGENT
from app.core.tool.tool_base import HandlerBase
from app.service import depends as service_depends


class WaitMessagesTool(HandlerBase):
    """挂起当前 Agent 直到有消息唤醒；没有任何未完成工作时报错、不挂起，避免无人唤醒的永久挂起。"""

    name: str = TOOL_WAIT_MESSAGES
    description: str = (
        "Pause yourself until a result arrives, instead of polling. Use it when you need a result "
        "before you can go on: a delegated child agent that is still working (including one that "
        "sent an interim report and whose own children are still working), or a "
        "background terminal command, including ones started earlier in this "
        "session. You do not have to wait before answering: anything that finishes after you answer "
        "resumes you with its result. You resume when a child reports (<agent_message "
        "report=...>), background work finishes (<background_result>), another agent messages "
        "you, or an immediate input arrives; results arrive one at a time, so call this tool "
        "again if you still need to wait for others. If nothing is pending, it fails immediately "
        "without pausing."
    )
    args_model: type[WaitMessagesArgs] = WaitMessagesArgs
    group = TOOL_GROUP_CHILD_AGENT

    def execute(self, execution_context: ToolExecutionContext) -> ToolObservation:
        # 标签由登记方或派生 Session 的标题给出，原样展示给模型。
        session_id = execution_context.session_id
        pending = OutstandingWork.of(session_id).labels
        if not pending and self._result_arrived(session_id, execution_context.run_id):
            return tool_success(
                tool_name=self.name,
                content="Something already arrived for you; you will see it next.",
                waiting=AwaitMessages(),
            )
        if not pending:
            return tool_error(
                self.name,
                (
                    "nothing to wait for: no derived session or background work is still running, "
                    "so you were not paused. Results that already arrived "
                    "are in the conversation or will appear before your next step; do not call "
                    "wait_messages again unless you start new work to wait for."
                ),
                tool_call_id=execution_context.tool_call_id,
            )
        return tool_success(
            tool_name=self.name,
            content=f"Paused until a result arrives. Still running: {', '.join(pending)}.",
            waiting=AwaitMessages(),
        )


    @staticmethod
    def _result_arrived(session_id: int, run_id: int | None) -> bool:
        """结论已到、还没并入：队列里有能推进本 Run 的消息，或命令结论正写入队列（登记已移除、行还没落库）。"""
        if OutstandingWork.exists(session_id):
            return True
        queue = service_depends.get_session_message_queue()
        return any(message.wakes(run_id) for message in queue.pending_nowait(session_id))

    def to_definition(self) -> ToolDefinition:
        return ToolDefinition(
            conversation_presentation="quiet",
            name=self.name,
            group=self.group,
            description=self.description,
            handler=self.execute,
            args_model=self.args_model,
        )


def build_wait_messages_definition() -> ToolDefinition:
    return WaitMessagesTool().to_definition()
