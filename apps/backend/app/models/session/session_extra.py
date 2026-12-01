"""Session 的持久化附属数据：分叉来源、派生调用与结果是否已读，不承载执行生命周期。"""

from pydantic import BaseModel, ConfigDict

from app.models.enums.reasoning_effort import ReasoningEffort
from app.models.run.run_record import RunRecord
from app.models.session.session_kind import (
    CONTEXT_COPY_SESSION_TYPES,
    FORK_SESSION_TYPES,
    SESSION_KINDS,
    USER_FACING_SESSION_TYPES,
    SessionType,
)


class SessionForkLaunch(BaseModel):
    """分支的初始配置；已删除的 Agent/模型身份可为空，用户重新选择后仍可继续。"""

    model_config = ConfigDict(extra="forbid", frozen=True)

    agent_id: str | None
    model_config_id: str | None
    reasoning_effort: ReasoningEffort | None

    @classmethod
    def from_run(cls, run: RunRecord) -> "SessionForkLaunch":
        """冻结某个 Run 的发起配置作为分支的初始配置。"""

        return cls(
            agent_id=run.agent_id,
            model_config_id=run.model_config_id,
            reasoning_effort=run.reasoning_effort,
        )


class SessionFork(BaseModel):
    """不可变的复制来源；侧栏挂在谁下面是另一件可改挂的事实（``SessionExtra.sidebar_parent_session_id``）。"""

    model_config = ConfigDict(extra="forbid", frozen=True)

    source_session_id: int
    source_title: str
    initial_launch: SessionForkLaunch


class SessionStart(BaseModel):
    """开出本 Session 的那次提议：发起方 Session 与它的 ``start_session`` 调用。

    会话归用户（不是派生，不被收回、不被发起方停止），只借这条关系把结论汇报回去
    （``SessionRecord.report_to``）；同一次提议开出的 Session 也按它认（重复点击返回同一个）。
    """

    model_config = ConfigDict(extra="forbid", frozen=True)

    session_id: int
    tool_call_id: str
    # 开出时提议方的标题快照（同 ``SessionFork.source_title``）：被开出的会话页头部「由〈它〉开出」读它，提议方
    # 之后改名或被删都不改写。提议方还没起名时为空。
    source_title: str | None


class SessionExtra(BaseModel):
    """Session JSON 列的严格结构，不开放任意扩展键。

    每个字段能出现在哪类 Session 上由 :meth:`validate_session_type` 定。
    """

    model_config = ConfigDict(extra="forbid", frozen=True)

    fork: SessionFork | None = None
    # 侧栏树上挂在哪个会话下面（只有侧栏会话有）：分叉挂在来源下，提议开出的（全新或带上下文）挂在提议方下。
    # 与派生关系（``deriver_session_id``，委派子 Agent）无关；删除上级时改挂到再上一级
    # （``SessionCrud.reparent_sidebar_children``），所以与不可变的创建事实（``fork``、``started_by``）分开存。
    sidebar_parent_session_id: int | None = None
    # 用户点了提议卡开出的会话记下提议来源（见 :class:`SessionStart`）；只有侧栏会话会带。
    started_by: SessionStart | None = None
    # 派生出本 Session 的那次委派调用（发起方 Session 里的 ``tool_call_id``）；发起方是
    # ``SessionRecord.deriver_session_id``。撤回发起方的一个回合时，按它找出这一回合派生的 Session 一并收回。
    deriving_call_id: str | None = None
    # 可写根：相对工作区根的 POSIX 路径，``None`` 为整个工作区。创建时定、之后不变；只有委派会带：委派时
    # 只能收窄，从委派再复制出的委派原样继承（规则与消费方见 ``core.permission.writable_root``）。
    writable_root: str | None = None
    # 侧栏会话最近一次落定的结果（完成或失败）用户还没看过。只由 Run 的落定点置真、用户的已读命令清掉，
    # 两处都按 JSON 路径原地改写（``SessionCrud.set_result_unread``），不整体改写 extra。委派子 Agent 的结果
    # 汇报给派生方、不给用户看，所以只有侧栏会话会带。
    result_unread: bool = False
    # 被收回时的当前 Run：它及更早的 Run 不再汇报（``reporting``）。停止不等落定，赶不上已写完成的 Run，
    # 所以要一份持久事实；之后新工作开出的 Run 编号更大，照常汇报。写入方见 ``SessionRecall.mark_cutoff``。
    recalled_through_run_id: int | None = None

    def validate_session_type(self, session_type: SessionType) -> None:
        """在持久化读取边界一次校验类型与附属数据，错误数据直接失败。"""
        # 分叉一定带复制来源；委派带不带取决于是否带上下文；用户新建的会话没有。
        if self.fork is None and session_type in FORK_SESSION_TYPES:
            raise ValueError(f"{session_type} is missing its fork metadata")
        if self.fork is not None and session_type not in CONTEXT_COPY_SESSION_TYPES:
            raise ValueError(f"{session_type} carries invalid fork metadata")
        # 只有 Agent 派生出的 Session 能带；委派入口总会写上。
        if self.deriving_call_id is not None and not SESSION_KINDS[session_type].derived:
            raise ValueError(f"{session_type} carries invalid deriving call metadata")
        if self.recalled_through_run_id is not None and not SESSION_KINDS[session_type].derived:
            raise ValueError(f"{session_type} carries invalid recall metadata")
        # 侧栏会话恒为整个工作区：只有委派收窄，侧栏会话只从侧栏会话复制（``_require_forkable``）。
        if self.writable_root is not None and not SESSION_KINDS[session_type].derived:
            raise ValueError(f"{session_type} carries invalid writable root")
        if self.sidebar_parent_session_id is not None and session_type not in USER_FACING_SESSION_TYPES:
            raise ValueError(f"{session_type} carries invalid tree parent")
        if self.started_by is not None and session_type not in USER_FACING_SESSION_TYPES:
            raise ValueError(f"{session_type} carries invalid start metadata")
        if self.result_unread and session_type not in USER_FACING_SESSION_TYPES:
            raise ValueError(f"{session_type} carries invalid unread result")
