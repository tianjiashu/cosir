"""Session fork 领域异常。"""

from app.models.errors.request_rejected import RejectionKind, RequestRejected


class SessionForkConflictError(RequestRejected):
    """Session fork 因源会话当前状态不可用而被拒绝。"""

    kind = RejectionKind.CONFLICT

    def __init__(self, code: str, message: str, *, retryable: bool = True) -> None:
        super().__init__(message)
        self.code = code
        # 源 Session 忙（Run 未落定、workspace 操作中）稍后可重试；源 Session 类型不支持 fork 则不可重试。
        self.retryable = retryable
