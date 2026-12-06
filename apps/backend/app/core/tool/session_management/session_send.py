"""session_send：向同工作区的另一 Session 投递一条消息；调度由收件方的 actor 决定。

发给自己委派的子 Agent 的是主人交代的工作（带来源的用户输入），发给其他会话的是 Agent 消息（只是信息）。
消息体的构造与委派共用（``core.tool.multi_agent.outgoing_message``）。
"""

import json
from typing import cast

from app.common.config.logging.logger import log
from app.core.agents.agent_profile import AgentProfileConfigError, AgentProfileType
from app.core.tool.multi_agent.outgoing_message import prepare_agent_message, prepare_assignment
from app.core.tool.results.tool_error import tool_error
from app.core.tool.results.tool_success import tool_success
from app.core.tool.schemas import (
    TOOL_SESSION_SEND,
    ToolDefinition,
    ToolExecutionContext,
    ToolObservation,
)
from app.core.tool.schemas.tool_grouping import TOOL_GROUP_CHILD_AGENT
from app.core.tool.session_management.addressing import find_workspace_session
from app.core.tool.session_management.args.session_send_args import SessionSendArgs
from app.core.tool.tool_base import HandlerBase
from app.core.workflow.dispatch_policy import Action, Deliver, StartRun, Stay, Wake
from app.core.workflow.message_queue.pending_messages import PendingMessages
from app.core.workflow.message_queue.session_message import LaunchInputBody, RunLaunch
from app.core.workflow.run_outcome_for_model import describe_run_end
from app.models.errors.input_errors import UserInputRejectedError
from app.models.message_context.conversation_input import InputOrigin, MessageSource
from app.models.run.run_record import RunRecord
from app.models.run.run_status import RunStatus
from app.models.session.session_kind import SessionType
from app.models.session.session_record import SessionRecord
from app.service.depends import (
    get_model_config_service,
    get_session_message_queue,
    get_session_service,
    get_workspace_service,
)
from app.session_runtime.session_runtime_space_registry import session_runtime_spaces

# 上一个 Run 停在这两种状态时，额度归零、收件方不会自己开 Run（``AutoRunBudget``）。
_HALTED = frozenset({RunStatus.CANCELLED.value, RunStatus.FAILED.value})


class SessionSendTool(HandlerBase):
    """投递成功只表示消息入队；回信须另发一条消息。"""

    name: str = TOOL_SESSION_SEND
    # 对照 Claude Code 的 SendMessage 补了三点：收件方看不到你的对话；别追问「做完没」；别让别的会话
    # 替你做自己被拒的事——不同会话的终端权限与批准不同，转托就绕过了限制。
    description: str = (
        "Send a message to another session in this workspace using its session_id. The message is "
        "delivered once and sending does not wait; delivery means it reached that session, not "
        "that it was read or agreed to. The result says what the message does there: read before "
        "its next step if it is running, wake it if it is paused, or start a new run if it is idle.\n"
        "- The recipient does not see your conversation, and your plain replies never reach it: "
        "make the message self-contained, and point at files by path instead of pasting them.\n"
        "- A session you derived (a delegated child agent) or one the user started from your "
        "proposal reports back to you automatically when the work your message starts settles "
        "(not for runs the user started there, or after you stop it); other sessions do not, so "
        "reply with session_send to the source_session_id of an <agent_message> that is not a "
        "report, but only when it needs an answer: every message you send may start that session "
        "again.\n"
        "- Do not send 'are you done?' messages: wait for the report with wait_messages, or check "
        "its progress with session_read.\n"
        "- Never ask another session to do what your own tools refused, such as a command your "
        "session's terminal permissions do not allow; tell the user instead."
    )
    args_model: type[SessionSendArgs] = SessionSendArgs
    group = TOOL_GROUP_CHILD_AGENT

    def __init__(self) -> None:
        self._session_service = get_session_service()
        self._workspace_service = get_workspace_service()

    def execute(
        self,
        session_id: int,
        message: str,
        execution_context: ToolExecutionContext,
    ) -> ToolObservation:
        """投递一条 immediate 消息，运行中、挂起与空闲的去向统一由收件方决定；结果告诉发送方消息的去向（对照
        Claude Code 的 delivered / queued：只说「送达」时，发送方分不清对方是顺手看到、被唤醒、为它开了新 Run
        还是被扣着）。

        去向在 Session 闸门内、入队之后由收件方 actor 判定（``SessionActor.preview``，与它自己推进用的
        ``Action.decide`` 同一份事实与规则），之后对方怎么推进归它的 actor。唯一的出入在停止：对方正在被停止时
        判定为「运行中会读到」，消息实际在停止落定后再判定。
        """
        target = find_workspace_session(self.name, session_id, execution_context)
        if isinstance(target, ToolObservation):
            return target
        sender = self._session_service.get_session(execution_context.session_id)
        if self._outranks_sender(target, execution_context):
            return tool_error(
                self.name,
                f"Session {session_id} has broader terminal permissions than yours, so it cannot take "
                "messages from you. Ask the user if that session should do this.",
            )
        try:
            space = session_runtime_spaces.get_or_create(session_id)
            with space.operation():
                current = self._session_service.require_current_run(target.id)
                launch = self._target_launch(target, current, execution_context)
                if isinstance(launch, ToolObservation):
                    return launch
                message_id = session_runtime_spaces.enqueue(
                    session_id,
                    prepare_assignment(
                        message,
                        origin=InputOrigin(
                            session_id=sender.id, name=sender.title, relation="delegated"
                        ),
                        launch=launch,
                    )
                    if target.derived_by(sender.id)
                    else prepare_agent_message(
                        message,
                        source=MessageSource(session_id=sender.id, name=sender.title),
                        launch=launch,
                    ),
                )
                effect = self._effect(space.actor.preview(message_id), current)
        except KeyError:
            # 寻址之后、闸门之内对方被删除。
            return tool_error(self.name, f"Target session {session_id} is unavailable.")
        except UserInputRejectedError as exc:
            return tool_error(self.name, exc.message)
        return tool_success(
            tool_name=self.name,
            content=json.dumps(
                {"session_id": session_id, "status": "delivered", **effect},
                separators=(",", ":"),
            ),
            display_data={
                "kind": "agent-session-result",
                "operation": "send",
                "session_id": session_id,
                "agent_name": target.title,
            },
        )

    def _outranks_sender(self, target: SessionRecord, context: ToolExecutionContext) -> bool:
        """收件方的终端权限比发送方宽，且不在同一棵派生树里：拒绝，免得借它之手越过自己的权限。

        同一棵树里（派生方与它的子 Agent）不受限：子 Agent 的有效权限从不超过祖先，用户对整棵树给的是
        根会话的权限；派生汇报本来也不走这里。
        """
        sessions = self._session_service
        if sessions.derivation_root_id(target.id) == sessions.derivation_root_id(context.session_id):
            return False
        return (
            context.terminal_permission_mode == "request_approval"
            and sessions.effective_terminal_mode(target.id) == "full_access"
        )

    @staticmethod
    def _effect(action: Action, current: RunRecord | None) -> dict[str, str]:
        """把收件方 actor 对这条消息的判定（``SessionActor.preview``）翻成给发送方的去向。"""
        if isinstance(action, Deliver):
            return {"recipient": "running", "effect": "it reads your message before its next step"}
        if isinstance(action, Wake):
            return {"recipient": "paused", "effect": "your message wakes it"}
        if isinstance(action, StartRun):
            return {"recipient": "idle", "effect": "your message starts a new run"}
        if isinstance(action, Stay) and action.held:
            # 扣住只有两种原因（``AutoRunBudget``）：上一个 Run 被停下或失败，或自动续跑用完了；说出是哪一种。
            why = (
                f"its last run {describe_run_end(current.end_reason)}"
                if current is not None and current.status in _HALTED
                else "its automatic runs are used up"
            )
            return {
                "recipient": "idle",
                "effect": f"it does not start on its own right now ({why}); your message is read when its "
                "user or deriver next speaks to it",
            }
        if isinstance(action, Stay) and action.unavailable:
            return {
                "recipient": "idle",
                "effect": "its model is no longer configured; your message waits until the user picks one",
            }
        return {"recipient": "idle", "effect": "your message waits in its queue and is read on its next run"}

    def _target_launch(
        self,
        target: SessionRecord,
        current: RunRecord | None,
        execution_context: ToolExecutionContext,
    ) -> RunLaunch | ToolObservation:
        """只读收件方配置。首 Run 尚未建立时，继承 actor 将选中的启动输入。"""
        if current is None:
            first = PendingMessages.of(get_session_message_queue().pending_nowait(target.id)).next_input(
                get_model_config_service().available_ids()
            )
            if first is not None:
                launch = cast(LaunchInputBody, first.body).launch
                return launch
            initial = RunLaunch.from_fork(target)
            if initial is not None:
                return initial
            return tool_error(self.name, "The target session has no launch configuration yet.")
        # 按子 Agent 配置建的委派每次按当前配置重算；带上下文的委派（有复制来源）是发起方的副本，没有子
        # Agent 配置，沿用它自己的 Run。
        if target.session_type == SessionType.DELEGATED and target.extra.fork is None:
            return self._child_profile_launch(target, current, execution_context)
        launch = RunLaunch.from_run(current)
        if launch is None:
            return tool_error(self.name, "The target session's model configuration is unavailable.")
        return launch

    def _child_profile_launch(
        self,
        child_session: SessionRecord,
        current_run: RunRecord,
        execution_context: ToolExecutionContext,
    ) -> RunLaunch | ToolObservation:
        """委派子 Agent 的发起配置每次按当前 profile 重算：profile 改了，下一个新 Run 就生效。"""
        try:
            workspace = self._workspace_service.get_workspace(child_session.workspace_id)
            from app.common.config.configuration import get_agent_registry

            current_profile = get_agent_registry().resolve(
                workspace.root_path,
                current_run.agent_id or "",
            )
        except (AgentProfileConfigError, KeyError, RuntimeError) as exc:
            log.warning(
                "session_send_profile_unavailable",
                extra={
                    "msg": "workspace 子 Agent 配置无效，拒绝创建 follow-up Run",
                    "data": {
                        "parent_run_id": execution_context.run_id,
                        "child_session_id": child_session.id,
                        "error_type": type(exc).__name__,
                    },
                },
            )
            return tool_error(
                self.name,
                "The child agent configuration for this workspace is invalid.",
            )
        if current_profile is None or current_profile.agent_type is not AgentProfileType.CHILD:
            return tool_error(
                self.name,
                "The child agent is no longer available in this workspace.",
            )
        reasoning_effort = (
            current_profile.model_settings.reasoning_effort
            if current_profile.model_settings is not None
            else None
        )
        return RunLaunch(
            agent_id=current_run.agent_id or "",
            model_config_id=current_profile.model_config_id
            or cast(str, current_run.model_config_id),
            reasoning_effort=reasoning_effort,
        )

    def to_definition(self) -> ToolDefinition:
        """线程直跑：工具观察只确认消息已入队。"""
        return ToolDefinition(
            name=self.name,
            group=self.group,
            description=self.description,
            handler=self.execute,
            args_model=self.args_model,
            # 同工作区 Session 间的消息是少数协作场景才用，延迟加载。
            deferred=True,
        )


def build_session_send_definition() -> ToolDefinition:
    """供工具注册表登记的 session_send 定义。"""
    return SessionSendTool().to_definition()
