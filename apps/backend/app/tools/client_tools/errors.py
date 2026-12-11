"""宿主调用的错误类型与链路层错误码。

错误码分两层：这里的通用错误码由链路与客户端工具契约产生（宿主未连接、超时、取消、客户端没有这个工具等），由
``host_error_observation`` 统一转成工具观察；能力层错误码由各能力在宿主侧定义（如浏览器的
``TAB_NOT_FOUND``），同样以 :class:`HostCallError` 上浮，由使用它的工具自己解释。
"""

from typing import Final

from app.core.workflow.cancel.stop_cause import StopCause, StopPhase

UNAVAILABLE: Final = "UNAVAILABLE"
# 后端没等到答复；客户端自己到点停下并答复的是 ``DEADLINE_EXCEEDED``。
TIMEOUT: Final = "TIMEOUT"
DEADLINE_EXCEEDED: Final = "DEADLINE_EXCEEDED"
CANCELLED: Final = "CANCELLED"
# 已连接的客户端没有上报这个工具；请求不会发出。
TOOL_UNSUPPORTED: Final = "TOOL_UNSUPPORTED"
INVALID_PARAMS: Final = "INVALID_PARAMS"
INTERNAL: Final = "INTERNAL"


class HostCallError(Exception):
    """一次宿主调用的失败；``code`` 是稳定的错误码，``message`` 是宿主给出的说明。"""

    def __init__(self, code: str, message: str) -> None:
        super().__init__(f"{code}: {message}")
        self.code = code
        self.message = message


class HostCallStopped(HostCallError):
    """后端这边停下了在途调用（``CANCELLED``）：停止原因在后端，说明由它给出。

    宿主自己停下的操作（用户在地址栏导航、标签被关）同样是 ``CANCELLED``，但原因在宿主的 ``message`` 里，
    以普通 :class:`HostCallError` 上浮。
    """

    def __init__(self, cause: StopCause) -> None:
        super().__init__(CANCELLED, cause.describe(StopPhase.IN_FLIGHT))
        self.cause = cause
