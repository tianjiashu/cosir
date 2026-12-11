"""后端调用宿主的唯一入口，以及通用失败到工具观察的转换。

两个入口共用同一套等待、取消与时限：:func:`call_client_tool` 调用客户端工具（带执行上下文，调用被撤销即取消）；
:func:`call_host` 调用其余宿主方法（如浏览器标签对账），不属于某次工具调用，只受时限约束。都只能在工作线程里用。
"""

from __future__ import annotations

from concurrent.futures import Future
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
from app.tools.client_tools.errors import (
    CANCELLED,
    DEADLINE_EXCEEDED,
    INVALID_PARAMS,
    TIMEOUT,
    TOOL_UNSUPPORTED,
    UNAVAILABLE,
    HostCallError,
    HostCallStopped,
)

# 链路往返的余量：后端比客户端多等这么多，客户端的答复（包括到点停下的答复）总能先到，模型拿得到做到了哪一步。
_LINK_MARGIN_SECONDS = 5.0


def call_client_tool(
    name: str,
    arguments: dict[str, Any],
    *,
    context: dict[str, Any],
    execution_context: ToolExecutionContext,
    timeout_seconds: float,
) -> Any:
    """让客户端执行工具 ``name`` 并返回它的结果。

    ``arguments`` 是模型给的参数（客户端按导出的契约校验）；``context`` 是执行要用、只有后端知道的事实，两者分开放，
    参数名不会与它相撞。``timeout_seconds`` 是客户端执行的时限，随请求带去、由客户端守（到点以
    ``DEADLINE_EXCEEDED`` 答复）；后端多等一段链路余量，等不到才按 ``TIMEOUT`` 失败。

    异常:
        HostCallError: 链路、契约或能力层失败；后端停下的调用是其子类 ``HostCallStopped``。
    """

    future = service_depends.get_host_link().submit_tool(
        name,
        {
            "name": name,
            "session_id": execution_context.session_id,
            "arguments": arguments,
            "context": context,
            "timeout_ms": round(timeout_seconds * 1000),
        },
        {
            "session_id": execution_context.session_id,
            "tool_call_id": execution_context.tool_call_id,
            "tool": name,
        },
    )
    return _wait(future, execution_context, timeout_seconds + _LINK_MARGIN_SECONDS)


def call_host(method: str, params: dict[str, Any], *, timeout_seconds: float) -> Any:
    """调用一个不是客户端工具的宿主方法并返回其结果。

    异常:
        HostCallError: 链路层或能力层失败。
    """

    future = service_depends.get_host_link().submit(method, params, {})
    return _wait(future, None, timeout_seconds)


def _wait(
    future: Future[Any], execution_context: ToolExecutionContext | None, timeout_seconds: float
) -> Any:
    """超时与取消也以 :class:`HostCallError`（``TIMEOUT`` / ``CANCELLED``）上浮，调用方只需一个 ``except``。"""

    try:
        return wait_for_call(future, execution_context, timeout_seconds)
    except ToolCallStopped as exc:
        raise HostCallStopped(exc.cause) from exc
    except CallDeadlineExceeded as exc:
        raise HostCallError(TIMEOUT, f"no response within {timeout_seconds:.0f} seconds") from exc


def host_error_observation(
    tool_name: str, error: HostCallError, tool_call_id: str = ""
) -> ToolObservation:
    """把通用失败转成工具观察；工具未解释的能力层错误码按通用失败处理。"""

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
        )
    if error.code in (TIMEOUT, DEADLINE_EXCEEDED):
        return tool_error(
            tool_name,
            f"The desktop app did not respond in time ({error.message}); the action may still "
            "have taken effect. Check the current state before retrying.",
            tool_call_id,
        )
    message = error.message.rstrip(".")
    if error.code == INVALID_PARAMS:
        # 宿主的运行期校验（地址不合法、请求序号不存在等），消息已点名哪里不对。
        return tool_error(tool_name, f"{message}. Fix the arguments and call again.", tool_call_id)
    if error.code == TOOL_UNSUPPORTED:
        # 当前客户端不提供这个工具（客户端与后端版本不一致，或换了种类不同的客户端），模型修不了。
        return tool_error(
            tool_name,
            "The desktop app does not support this action (the app and its backend may be different "
            "versions). Do not retry; tell the user to restart or update the app.",
            tool_call_id,
        )
    # INTERNAL 与没登记的码：宿主做到一半出的错，动作可能已生效。
    return tool_error(
        tool_name,
        f"The desktop app failed to perform the action ({error.code}: {message}). It may have taken "
        "effect: check the current state before acting again, and tell the user if it repeats.",
        tool_call_id,
    )
