"""后端调用宿主方法的唯一入口，以及链路层错误到工具观察的转换。

调用方只在工作线程里经 :func:`call_host` 调用宿主：投递、等待、取消与时限都在这里收口，调用方只处理
结果与它自己能力的错误码。工具带执行上下文调用（调用被撤销即取消）；工具之外的调用方（如浏览器标签
对账）不带，只受时限约束。
"""

from __future__ import annotations

from typing import Any

from app.core.tool.results.tool_cancelled import tool_cancelled
from app.core.tool.results.tool_error import tool_error
from app.core.tool.schemas import ToolExecutionContext, ToolObservation
from app.core.workflow.cancel.stop_cause import StopPhase
from app.service import depends as service_depends
from app.tools.cancellable_wait import (
    CallDeadlineExceeded,
    ToolCallStopped,
    wait_for_call,
)
from app.tools.host.errors import (
    CANCELLED,
    INVALID_PARAMS,
    METHOD_NOT_FOUND,
    TIMEOUT,
    UNAVAILABLE,
    HostCallError,
    HostCallStopped,
)


def call_host(
    method: str,
    params: dict[str, Any],
    *,
    execution_context: ToolExecutionContext | None,
    timeout_seconds: float,
) -> Any:
    """调用宿主方法并返回其结果；只能在工作线程调用（会阻塞等应答）。

    超时与取消也以 :class:`HostCallError`（``TIMEOUT`` / ``CANCELLED``）上浮，工具只需一个
    ``except`` 分支：自己能力的错误码自己解释，其余交给 :func:`host_error_observation`。

    异常:
        HostCallError: 链路层或能力层失败。
    """

    meta: dict[str, Any] = {}
    if execution_context is not None:
        meta = {
            "session_id": execution_context.session_id,
            "tool_call_id": execution_context.tool_call_id,
        }
    future = service_depends.get_host_link().submit(method, params, meta)
    try:
        return wait_for_call(future, execution_context, timeout_seconds)
    except ToolCallStopped as exc:
        raise HostCallStopped(exc.cause) from exc
    except CallDeadlineExceeded as exc:
        raise HostCallError(TIMEOUT, f"no response within {timeout_seconds:.0f} seconds") from exc


def host_error_observation(
    tool_name: str, error: HostCallError, tool_call_id: str = ""
) -> ToolObservation:
    """把链路层失败转成工具观察；工具未解释的能力层错误码按通用失败处理。"""

    if isinstance(error, HostCallStopped):
        return tool_cancelled(tool_name, tool_call_id, reason=error.message)
    if error.code == CANCELLED:
        # 宿主自己停下（用户在地址栏导航、标签被关）：原因在宿主的说明里。
        return tool_cancelled(
            tool_name, tool_call_id, reason=f"{error.message}; {StopPhase.IN_FLIGHT.text}."
        )
    if error.code == UNAVAILABLE:
        return tool_error(
            tool_name,
            "The desktop app is not available (the backend is not running inside it, or it is "
            "reconnecting). This capability cannot be used right now; do not retry in a loop.",
            tool_call_id,
            status_hint="宿主不可用",
        )
    if error.code == TIMEOUT:
        return tool_error(
            tool_name,
            f"The desktop app did not respond in time ({error.message}); the action may still "
            "have taken effect. Check the current state before retrying.",
            tool_call_id,
            status_hint="宿主超时",
        )
    message = error.message.rstrip(".")
    if error.code == INVALID_PARAMS:
        # 宿主的运行期校验（地址不合法、请求序号不存在等），消息已点名哪里不对。
        return tool_error(
            tool_name, f"{message}. Fix the arguments and call again.", tool_call_id, status_hint="参数无效"
        )
    if error.code == METHOD_NOT_FOUND:
        # 只会在宿主与后端版本不一致时出现，模型修不了。
        return tool_error(
            tool_name,
            "The desktop app does not support this action (the app and its backend may be different "
            "versions). Do not retry; tell the user to restart or update the app.",
            tool_call_id,
            status_hint="宿主不支持",
        )
    # INTERNAL 与没登记的码：宿主做到一半出的错，动作可能已生效。
    return tool_error(
        tool_name,
        f"The desktop app failed to perform the action ({error.code}: {message}). It may have taken "
        "effect: check the current state before acting again, and tell the user if it repeats.",
        tool_call_id,
    )
