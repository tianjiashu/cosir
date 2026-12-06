"""一次 Run 驱动的 Run / Session 级事实与驱动期状态：节点经 ``_runtime_context()`` 读取。"""

from __future__ import annotations

import asyncio
from dataclasses import dataclass, field
from pathlib import Path
from typing import TYPE_CHECKING, cast

from app.core.events import EventSink
from app.core.events.event_sink import event_sink
from app.core.llm_provider.model_factory import build_chat_model
from app.core.tool.multi_agent.session_tool_scope import banned_session_tools
from app.core.tool.schemas.request_tools import RequestTools
from app.core.workflow.cancel.drive_stop_scope import DriveStopScope
from app.core.workflow.cancel.run_cancellation_registry import (
    CancelReason,
    cancel_end_reason,
    cancellation_registry,
)
from app.core.workflow.execution_state.run_mailbox import RunMailbox
from app.core.workflow.execution_state.run_usage_stats import RunUsageStats
from app.models.run.run_record import RunRecord
from app.models.session.session_record import SessionRecord
from app.models.workspace_record import WorkspaceRecord
from app.session_runtime.session_runtime_space_registry import session_runtime_spaces

if TYPE_CHECKING:
    from app.core.agents.agent_runtime_config import AgentRuntimeConfig
    from app.core.context.runtime_message_context_manager import RuntimeMessageContextManager
    from app.core.llm_provider.base.chat_model import ChatModel
    from app.session_runtime.session_runtime_space import SessionRuntimeSpace


@dataclass
class RuntimeContext:
    """每次驱动重新装配，不参与恢复：数据事实在 Run 进度与 Session context。

    只承载随 Run / Session 变化的事实与对象；进程级单例（Run 状态写入、外部消息队列、工具系统）由节点经
    ``app.service.depends`` / ``app.config.configuration`` 直接取用，不在此转手。事件只经
    ``event_sink`` 回调交出，core 因此不依赖 Assistant Transport；节点用 ``execution_scope.emit``
    发事件，sink 失败在那里降级。后一组字段是驱动期状态，由 ``ReactLikeWorkflow`` 读取进度后补齐或改写。
    """

    # —— 装配方注入：本次 Run 的事实 ——
    run: RunRecord
    session: SessionRecord
    workspace: WorkspaceRecord
    # 本次 Run 的 Agent 运行时配置：Agent 定义与模型选择的最终解析，模型字段已完整。
    agent: AgentRuntimeConfig
    # Session 固化工具里本 Run 不准入的那部分（派生限制）：请求工具集据此算准入名单，工具准入通知据此
    # 告诉模型「为什么不能用」。
    banned_tools: frozenset[str]
    # 这次驱动之前 Session 的当前 Run 是什么样：新 Run 是上一个 Run，恢复是本 Run 迁回 running 前的
    # 记录（恢复会清空结束原因），唤醒为 None。只供驱动开始时推导通知（``drive_notices``）。
    preceding_run: RunRecord | None
    session_space: SessionRuntimeSpace
    event_sink: EventSink
    # 本次驱动独占的模型 client（主线与标题支线共用）：装配时构造，由 ``ReactLikeWorkflow.run`` 在驱动结束时关闭。
    model: ChatModel
    # 进入本次驱动的唯一通道：调度方投来的外部队列行副本，与驱动内通知（驱动开始时推导的工具准入
    # 与用户已停止、续写，经 ``mailbox.notify``，不落库）；prepare_input 取光。
    mailbox: RunMailbox

    # —— workflow 驱动期补齐 / 可变状态 ——
    usage_stats: RunUsageStats = field(default_factory=RunUsageStats)
    # 本次驱动起的标题支线（``branch.session_title``）；复用 ``model``，由 workflow 在关闭 client 前
    # 收尾。「本 Run 是否起过」看执行状态 ``title_requested``，不看这个字段。
    title_branch: asyncio.Task[None] | None = None
    # 本次驱动定位到的工作区指令文件 ``(相对路径, 绝对路径)``，配置对账用（见 ``SourceContext``）：定位要
    # 逐层扫目录，所以每次驱动只定位一次，由 workflow 在驱动开始时写入。
    workspace_instruction: tuple[Path, Path] | None = None

    @classmethod
    def for_run(
        cls, run: RunRecord, preceding_run: RunRecord | None
    ) -> RuntimeContext:
        """为单个 Run 的一次驱动装配运行上下文，算出本 Run 禁用的工具。

        Session、工作区与 mailbox 取自 Run 所属 Session 的运行时空间（空间按 Session 只物化一次，这里不再
        重复读库）；Agent 配置由 ``AgentRuntimeConfig.for_run`` 合成，事件回调经
        ``app.service.depends`` 取 projector——core 因此不直接依赖 Assistant Transport。

        模型 client 在这里按解析好的模型构造：只做本地构造、不发请求，但新建 HTTP client 有阻塞 IO，
        装配本就在工作线程里跑。构造放在最后：之前的步骤失败不会留下没人关闭的 client。关闭归
        ``ReactLikeWorkflow.run``，调用方装配完必须交给它驱动；进程关闭恰在装配返回时取消驱动会丢下这个
        client，进程随即退出，不另处理。

        ``banned_tools`` 是 Session 固化工具里这类 Session 不能用的（``session_tool_scope.banned_session_tools``）。
        禁用集合按本 Run 现算，所以改 ``AGENT_MAX_DERIVATION_DEPTH`` 对下一次 Run 即时生效——但只对复制了
        来源 schema 的 Session 有效，新建 Session 在固化时就没有那些工具声明（见 ``session_tool_scope`` 模块
        说明）。准入名单与发给模型的定义见 :meth:`request_tools`。工具准入通知不在这里：它要对照上下文，
        由 workflow 在 ``begin_run`` 之后推导（``drive_notices``）。
        """

        from app.core.agents.agent_runtime_config import AgentRuntimeConfig

        session_space = session_runtime_spaces.get_or_create(run.session_id)
        session = session_space.current_task
        session_tools = frozenset(session_space.session_tool_names)
        # 先与 ``session_tools`` 求交——模型手里没有的工具不算「被禁」，通知不该提它。
        banned = banned_session_tools(session.session_type, session.derivation_depth, session_tools)
        agent = AgentRuntimeConfig.for_run(run)
        return cls(
            run=run,
            session=session,
            workspace=session_space.current_workspace,
            agent=agent,
            banned_tools=banned,
            preceding_run=preceding_run,
            session_space=session_space,
            event_sink=event_sink(),
            model=build_chat_model(agent.model),
            mailbox=session_space.mailbox,
        )

    def request_tools(self, context: RuntimeMessageContextManager) -> RequestTools:
        """这一次模型请求的工具集（定义与准入名单）；每次请求现取，规则见 ``request_tools`` 模块。

        ``context`` 是本次驱动的上下文（节点里的 ``_message_context()``）：已加载的延迟工具从它推导。
        """
        return RequestTools.derive(
            self.session_space.session_tool_schemas,
            self.banned_tools,
            deferred_schemas=self.session_space.session_deferred_schemas,
            loaded_builtin=context.loaded_builtin_tools(),
            external_loads=context.external_tool_loads(),
        )

    def is_cancelled(self) -> bool:
        """本 Session 是否收到停止信号；只读进程内注册表、不查库。给不等待的检查点用，等待用 :meth:`stop_scope`。"""
        return cancellation_registry.is_cancelled(self.session.id)

    def stop_scope(self, waiting: str) -> DriveStopScope:
        """包住一段等待：本 Session 的停止信号当场打断它（转成 ``RunStopped``）；``waiting`` 只进日志。"""
        return DriveStopScope(self.session.id, waiting)

    def cancel_end_reason(self) -> str:
        """检查点检出停止后落库的结束原因（按信号来源）；只在 :meth:`is_cancelled` 为真后调用。"""
        return cancel_end_reason(cast(CancelReason, cancellation_registry.reason(self.session.id)))
