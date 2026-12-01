"""delegate_task 工具 handler：把一次委派落地为一个子 Agent Session，投递任务说明后当场完成。

委派是多 Agent 编排，不是后台执行的工具：调用在建好子 Session、投递完任务说明时就完成了，之后的进展
属于子 Session 自己。它的每个 Run 落定时由编排把结论以 Agent 消息汇报给本 Session
（``core.orchestration.reporting``）；父侧用 ``wait_messages`` 挂起等待，或 ``session_read``
查询。参数校验与准入门禁归 ``ToolAccessGate``。
"""

import json
from typing import Any, Literal, cast

from app.config.logging.logger import log
from app.core.agents.agent_profile import (
    AgentProfile,
    AgentProfileType,
)
from app.core.orchestration.derivation import DERIVATIONS
from app.core.orchestration.session_recall import SessionRecall
from app.core.permission.writable_root import WritableRootError, narrow
from app.core.tool.multi_agent.agent_message import prepare_agent_message
from app.core.tool.multi_agent.args.delegate_task_args import DelegateTaskArgs
from app.core.tool.multi_agent.session_tool_scope import freeze_tool_surface, tools_for_session
from app.core.tool.results.tool_cancelled import tool_cancelled
from app.core.tool.results.tool_error import tool_error
from app.core.tool.results.tool_success import tool_success
from app.core.tool.schemas import (
    TOOL_DELEGATE_TASK,
    ToolDefinition,
    ToolExecutionContext,
    ToolObservation,
)
from app.core.tool.schemas.tool_grouping import TOOL_GROUP_CHILD_AGENT
from app.core.tool.tool_base import HandlerBase
from app.core.workflow.message_queue.session_message import RunLaunch
from app.models.message_context.conversation_input import MessageSource
from app.models.session.session_extra import SessionExtra
from app.models.session.session_fork_errors import SessionForkConflictError
from app.models.session.session_kind import SessionType
from app.service.depends import (
    get_run_ledger,
    get_session_service,
)


class DelegateTaskTool(HandlerBase):
    """把一次 delegate_task 调用落地为已启动的子 Agent Session；不等子 Session 执行（结论见模块说明）。"""

    name: str = TOOL_DELEGATE_TASK
    # HandlerBase 要求提供类级描述；描述与工具集、workspace 候选无关（子 Agent 目录由系统提示词
    # 的工具能力目录层下发），进程级基础定义即为模型可见终稿。「何时用」对照 Claude Code 的 Agent
    # 工具改写：只说怎么用时，模型会把一两步就能查完的事也派出去，再照单全收子 Agent 的结论。与分叉
    # 共用的部分（代价、自己做还是交出去、汇报怎么来与怎么对待）在系统提示词工具层写一次
    # （``SystemPromptBuilder._handoff_rules``），这里只留委派独有的。
    description: str = (
        "Delegate a focused subtask to a child in a new background conversation the user does not "
        "talk to. By default (context \"fresh\") it is a child agent that runs with only your "
        "message as input — it cannot see this conversation — so the message must be a "
        "self-contained brief. With context \"fork\" it is a copy of you that already knows this "
        "whole conversation up to this call; results of the other calls in this same message are "
        "not carried over.\n"
        "\n"
        "When to use:\n"
        "A fresh child knows only what your message says: both handoffs drop detail, and neither "
        "side can tell what the other missed. A child handed your hypothesis tends to return it "
        "confirmed, and several at once spend tokens the user did not ask for. A fork avoids the "
        "handoff loss but carries this whole conversation into every request and shares your "
        "reasoning, so it is no independent check. You can check on a child with session_read and "
        "stop it with session_stop.\n"
        "- Delegate independent work that can run alongside yours, or an investigation that would "
        "mean reading across many files: you keep the conclusion, not the file dumps.\n"
        "- Delegate a review only when you want a read that is not anchored on yours: use a fresh "
        "child and give it the material, not your conclusion.\n"
        "- Fork when the part needs what this conversation already established.\n"
        "\n"
        "After the call:\n"
        "- It returns as soon as the child conversation is created.\n"
        "- A failed delegation is terminal: adjust the brief or ask the user rather than retrying "
        "identical arguments. An oversized call is rejected as a tool error, so trim or split the "
        "task."
    )
    args_model: type[DelegateTaskArgs] = DelegateTaskArgs
    group = TOOL_GROUP_CHILD_AGENT

    def __init__(self) -> None:
        """构造 delegate_task handler，并绑定委派所需的运行期服务依赖。

        参数:
            无。

        返回:
            无。

        异常:
            无（依赖由工具系统装配层提供；服务未初始化时由依赖装配层抛出异常）。

        副作用:
            在实例上绑定 Session 服务与 Run 读取服务；构造即解析依赖单例，因此必须晚于存储与运行期
            装配。
        """

        self._session_service = get_session_service()
        self._ledger = get_run_ledger()

    def execute(
        self,
        agent_name: str,
        message: str,
        execution_context: ToolExecutionContext,
        context: Literal["fresh", "fork"] = "fresh",
        child_agent_id: str | None = None,
        writable_root: str | None = None,
    ) -> ToolObservation:
        """建一个子 Session 并投递任务说明，返回已启动的观察；不等它执行。

        ``context`` 定子 Session 是谁：``fresh`` 按 ``child_agent_id`` 的子 Agent 配置新建，只带任务说明；
        ``fork`` 是本 Session 的只读副本，复制到这次调用为止的上下文、工具面与发起配置
        （``SessionService.delegate_with_context``）。``child_agent_id`` 与 ``context`` 的搭配由参数模型校验。
        ``writable_root`` 缺省继承本 Session 的，给出时只能收窄（``core.permission.writable_root.narrow``）。

        异常:
            无。参数校验由 ``ToolAccessGate`` 在准入门禁层统一完成，本方法信任已校验入参；委派过程的异常
            全部收口为 error 观察并写 ``delegate_task_exception`` 日志。

        副作用:
            创建子 Session（记下派生它的这次调用），投递任务说明，由子 Session 的 actor 开出 Run；本 Session
            正被收回时一并收回它、按取消返回（``SessionRecall.hand_over_assignment``）。
        """
        profile: AgentProfile | None = None
        if context == "fresh":
            profile = self._resolve_child(cast(str, child_agent_id), execution_context)
            if profile is None:
                return tool_error(
                    self.name,
                    f"delegate_task child not found: {child_agent_id}. "
                    f"The child agent '{child_agent_id}' is not available in this workspace; "
                    f"verify the child_agent_id against the available child agents "
                    f"before retrying.",
                )
        try:
            deriver = self._session_service.get_session(execution_context.session_id)
            depth = DERIVATIONS["delegate"].child_depth(deriver)
            child_writable_root = deriver.extra.writable_root
            if writable_root is not None:
                child_writable_root = narrow(
                    execution_context.workspace_root, child_writable_root, writable_root
                )
            if profile is None:
                child_session = self._session_service.delegate_with_context(
                    deriver.id,
                    run_id=execution_context.run_id,
                    tool_call_id=execution_context.tool_call_id,
                    title=agent_name,
                    derivation_depth=depth,
                    terminal_permission_mode=execution_context.terminal_permission_mode,
                    narrowed_root=child_writable_root if writable_root is not None else None,
                )
                # 副本沿用发起这次调用的 Run 的身份与模型（分叉时冻结在复制来源里）。
                launch = cast(RunLaunch, RunLaunch.from_fork(child_session))
            else:
                child_session = self._create_child(
                    profile, agent_name, depth, child_writable_root, execution_context
                )
                launch = self._child_launch(profile, cast(str, child_agent_id), execution_context)
            # 子 Session 的 actor 新开 Run。任务说明是父 Agent 说的话，以 Agent 消息投递：子 Agent 不会
            # 把它读成用户的请求。
            handed_over = SessionRecall(execution_context.session_id).hand_over_assignment(
                child_session.id,
                prepare_agent_message(
                    message,
                    source=MessageSource(
                        session_id=deriver.id, name=deriver.title, from_deriver=True
                    ),
                    launch=launch,
                ),
            )
            if not handed_over:
                return tool_cancelled(tool_name=self.name)
            return tool_success(
                tool_name=self.name,
                content=json.dumps(
                    {
                        "status": "started",
                        "child_session_id": child_session.id,
                        "context": context,
                        **({"child_agent_id": child_agent_id} if child_agent_id else {}),
                        "agent_name": agent_name,
                    },
                    separators=(",", ":"),
                ),
                display_data=self._delegation_display_data(
                    title=agent_name,
                    child_agent_id=child_agent_id,
                    child_session_id=child_session.id,
                    role=profile.role if profile is not None else None,
                    writable_root=child_writable_root,
                ),
            )
        except WritableRootError as e:
            return tool_error(self.name, f"could not delegate the task: {e}")
        except SessionForkConflictError as exc:
            # 带上下文的委派要复制本 Session：工作区正有结构性操作（删除、另一次复制）时稍后可重试；切点之前交出去的
            # 工作还没结束时不可重试（消息里写明等它们），也可以改用全新上下文。
            log.warning(
                "delegate_task_copy_conflict",
                extra={
                    "msg": "带上下文的委派被拒绝",
                    "data": {"session_id": execution_context.session_id, "code": exc.code},
                },
            )
            return tool_error(
                self.name,
                f"could not delegate the task: {exc.message}. "
                + ("Retry in a moment." if exc.retryable else 'Use context "fresh" instead.'),
            )
        except Exception as e:
            log.exception(
                "delegate_task_exception",
                extra={
                    "msg": "委托任务时发生异常",
                    "data": {
                        "parent_run_id": execution_context.run_id,
                        "child_agent_id": child_agent_id,
                        "context": context,
                        "error": str(e),
                    },
                },
            )
            return tool_error(
                tool_name=self.name,
                content="An error occurred while delegating the task.",
            )

    @staticmethod
    def _resolve_child(child_agent_id: str, execution_context: ToolExecutionContext) -> AgentProfile | None:
        """按工作区解析子 Agent 配置；解析不到或不是子 Agent 时记日志并返回 ``None``。

        ``resolve`` 的契约是不抛配置异常：坏配置由装载来源记日志后按「无配置」降级
        （见 ``AgentProfileScopeSource``），所以只有「解析不到」这一条失败路径。
        """
        from app.config.configuration import get_agent_registry

        profile = get_agent_registry().resolve(execution_context.workspace_root, child_agent_id)
        if profile is not None and profile.agent_type is AgentProfileType.CHILD:
            return profile
        log.warning(
            "delegate_child_resolve_failed",
            extra={
                "msg": "委派目标 child Agent 无法解析，返回工具错误",
                "data": {"parent_run_id": execution_context.run_id, "child_agent_id": child_agent_id},
            },
        )
        return None

    def _create_child(
        self,
        profile: AgentProfile,
        agent_name: str,
        depth: int,
        writable_root: str | None,
        execution_context: ToolExecutionContext,
    ):
        """按子 Agent 配置新建子 Session：工具面按配置选出、再按委派类型与深度过滤后固化。"""
        from app.config.configuration import get_tool_registry

        tools = profile.select_tools(get_tool_registry().get_all_definitions())
        return self._session_service.create_session(
            workspace_id=execution_context.workspace_id,
            title=agent_name,
            session_type=SessionType.DELEGATED,
            deriver_session_id=execution_context.session_id,
            extra=SessionExtra(
                deriving_call_id=execution_context.tool_call_id,
                writable_root=writable_root,
            ),
            tool_surface=freeze_tool_surface(
                tools_for_session(SessionType.DELEGATED, tools, depth=depth)
            ),
            derivation_depth=depth,
            # 子 Agent 取父会话此刻的有效权限；之后父会话降权，经派生方链上的祖先上限立即对它生效。
            terminal_permission_mode=execution_context.terminal_permission_mode,
        )

    def _child_launch(
        self, profile: AgentProfile, child_agent_id: str, execution_context: ToolExecutionContext
    ) -> RunLaunch:
        """子 Agent 的发起配置：模型与推理强度取配置里的，没配模型时沿用发起这次调用的 Run。"""
        parent_run = self._ledger.get_run(execution_context.run_id)
        return RunLaunch(
            agent_id=child_agent_id,
            model_config_id=profile.model_config_id or cast(str, parent_run.model_config_id),
            reasoning_effort=(
                profile.model_settings.reasoning_effort
                if profile.model_settings is not None
                else None
            ),
        )

    @staticmethod
    def _delegation_display_data(
        *,
        title: str,
        child_agent_id: str | None,
        delegation_id: int | None = None,
        child_session_id: int | None = None,
        role: str | None = None,
        writable_root: str | None = None,
    ) -> dict[str, Any]:
        """构造父级委派展示数据，不携带 prompt 或 child 正文。

        子 Agent 的最终输出属于 child session 的结果，不属于父级委派卡片；子 Session 的运行状态也不在
        这里：
        展示数据不是事实源，前端按 ``child_session_id`` 读应用级会话状态推送。
        """

        data: dict[str, Any] = {
            "kind": "delegation-result",
            "title": title,
        }
        # 带上下文的委派是自己的副本，没有子 Agent 配置可展示。
        if child_agent_id:
            data["child_agent_id"] = child_agent_id
        if role:
            data["role"] = role
        if delegation_id is not None:
            data["delegation_id"] = delegation_id
        if child_session_id is not None:
            data["child_session_id"] = child_session_id
        if writable_root is not None:
            data["writable_root"] = writable_root
        return data

    def to_definition(self) -> ToolDefinition:
        """构建 delegate_task 工具的注册定义。

        调用只建 child Session、投递任务说明就当场完成，同一回复里的多个委派因此串行执行也不慢；子 Agent
        各自由 child Session 的 actor 驱动，彼此并行运行。工具层**不声明** child 并发上限——不存在的契约
        不得下发给模型。

        参数:
            无。

        返回:
            使用进程内线程执行的 delegate_task 工具定义；
            工具观察仅确认 child Session 已建好、任务说明已投递，不等待 child workflow 完成。

        异常:
            无。

        副作用:
            生成结构 schema 基线；不读取 agent registry 或固化 workspace 候选。
        """

        return ToolDefinition(
            conversation_presentation="standalone",
            name=self.name,
            group=self.group,
            description=self.description,
            handler=self.execute,
            args_model=self.args_model,
            strict=True,
        )


def build_delegate_task_definition() -> ToolDefinition:
    """构建供工具注册表登记的 delegate_task 基础定义。

    CHILD 候选不在工具定义里固化（既无 ``enum`` 也不列举 ID 清单）：合法候选由系统提示词的
    工具能力目录层下发，目标是否可委派由 ``DelegateTaskTool.execute`` 在执行期按 workspace
    作用域解析内存 Registry 裁决。

    参数:
        无。

    返回:
        可直接注册到工具注册表的 delegate_task 工具定义。

    异常:
        无。

    副作用:
        创建 `DelegateTaskTool` 实例（解析 Session/Run 服务单例）并生成基础
        `ToolDefinition`；不创建 child Session、不启动委派。
    """

    return DelegateTaskTool().to_definition()
