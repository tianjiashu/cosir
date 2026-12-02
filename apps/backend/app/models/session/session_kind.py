"""Session 类型规则：每类 Session 是不是用户能操作的对话。

只是数据与纯规则，Session 一侧的唯一事实源。工具范围据本表过滤（``core.tool.multi_agent.session_tool_scope``）：
不是用户能操作的对话，就去掉需要用户界面的工具（工具在 ``ToolDefinition`` 上声明 ``needs_user_surface``，需要
用户作答的 ``user_decision`` 工具自动算）。派生方式、工具名与深度增量在
``core.orchestration.derivation.DERIVATIONS``，本表不认识工具名。

扩展：新增一类 Session，在 :class:`SessionType` 和 :data:`SESSION_KINDS` 各加一项。
"""

from dataclasses import dataclass
from enum import StrEnum
from typing import Literal


class SessionType(StrEnum):
    """会话类型的唯一值定义；数据库与 API 使用枚举的字符串值。"""

    USER = "user"
    USER_FORK = "user_fork"
    DELEGATED = "delegated"


FORK_SESSION_TYPES = frozenset({SessionType.USER_FORK})
# 上下文可以是复制来的（带 ``SessionExtra.fork``）：分叉总是，委派可选（带上下文的委派）。
CONTEXT_COPY_SESSION_TYPES = FORK_SESSION_TYPES | {SessionType.DELEGATED}
DerivationKind = Literal["delegate"]


@dataclass(frozen=True)
class SessionKind:
    """一类 Session 的两条规则。

    ``user_facing``：是不是侧栏里用户能操作的对话。为假的 Session（委派子 Agent）在前端只读：需要用户作答（提问）
    或要在面板里操作（交互终端、配置提议、提议新会话）的工具给了它也没人能用，调用后会永远等不到结果。

    ``derived``：是不是 Agent 派生出的。派生 Session 有派生方（``SessionRecord.deriver_session_id``，存储边界
    校验两者一致）、记着派生它的调用、能被派生方收回，交差只靠向派生方汇报。两条现在恰好互补，但说的是两件事：
    一个管界面，一个管编排。
    """

    user_facing: bool
    derived: bool


SESSION_KINDS: dict[SessionType, SessionKind] = {
    SessionType.USER: SessionKind(user_facing=True, derived=False),
    SessionType.USER_FORK: SessionKind(user_facing=True, derived=False),
    SessionType.DELEGATED: SessionKind(user_facing=False, derived=True),
}

# 侧栏会话的类型：侧栏列表、标题支线、终端工作台等「只对用户能操作的对话开放」的规则都从这里取。
USER_FACING_SESSION_TYPES: frozenset[SessionType] = frozenset(
    session_type for session_type, kind in SESSION_KINDS.items() if kind.user_facing
)
