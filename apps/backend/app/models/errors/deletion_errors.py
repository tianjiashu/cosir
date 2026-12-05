"""Session/workspace/run 删除领域异常。"""

from typing import ClassVar

from app.models.errors.request_rejected import RejectionKind, RequestRejected


class DeletionBusyError(RequestRejected):
    """表示目标资源正在执行不可并发的运行时操作；稍后重试可能成功。"""

    kind = RejectionKind.CONFLICT
    retryable = True
    _LABELS: ClassVar[dict[str, str]] = {"session": "会话", "workspace": "工作区"}

    def __init__(self, resource_type: str, resource_id: int) -> None:
        """构造忙碌异常。

        参数:
            resource_type: 资源类型，取 ``session`` 或 ``workspace``。
            resource_id: 资源标识。

        异常:
            KeyError: ``resource_type`` 不在支持范围内（调用写错）。
        """

        label = self._LABELS[resource_type]
        super().__init__(
            f"{label}正在执行其他操作，请稍后重试",
            diagnostic=f"{resource_type} {resource_id} has an active operation",
        )
        self.resource_type = resource_type
        self.resource_id = resource_id
        self.code = f"{resource_type.upper()}_BUSY"


class SessionNotDeletableError(RequestRejected):
    """Session 不能单独删除：委派子 Agent 的生命周期归派生它的 Session，随它删除（规则见 ``SESSION_KINDS``）。"""

    code = "SESSION_NOT_DELETABLE"
    kind = RejectionKind.CONFLICT

    def __init__(self, session_id: int) -> None:
        super().__init__(
            "子 Agent 随派生它的会话一起删除",
            diagnostic=f"session {session_id} is deleted together with the session that delegated it",
        )
