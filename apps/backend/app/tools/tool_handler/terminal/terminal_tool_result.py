"""终端工具的结果归一：观察结果与终端领域错误 → ``ToolObservation``。

展示字段投影由 ``tools/display/terminal_display.py`` 负责；本模块不持有终端状态。
"""

from __future__ import annotations

from collections.abc import Callable

from app.core.tool.results.tool_error import tool_error
from app.core.tool.results.tool_success import tool_success
from app.core.tool.schemas import ToolObservation
from app.tools.display.terminal_display import build_terminal_observation_display_data
from app.tools.terminal_runtime.errors import (
    TerminalError,
    TerminalIntegrationRequiredError,
    TerminalPrefillRejectedError,
)
from app.tools.terminal_runtime.observation.render import TerminalObservationResult

# 受控短提示（约 5 字）：只按错误类型映射，不透传异常正文；未登记的类型回落为「终端失败」。
_STATUS_HINTS: dict[type, str] = {
    TerminalPrefillRejectedError: "无法填入",
    TerminalIntegrationRequiredError: "缺少集成",
}


def observation_result(tool_name: str, result: TerminalObservationResult) -> ToolObservation:
    """read / write 的观察文本原样交给模型，展示数据投影动作行。"""

    return tool_success(
        tool_name=tool_name,
        content=result.text,
        display_data=build_terminal_observation_display_data(result),
    )


def with_terminal_errors(
    tool_name: str,
    action: Callable[[], ToolObservation],
) -> ToolObservation:
    """领域错误归一化为错误观察（事实来自 message，下一步动作来自错误类型的 advice）；其他异常继续
    上抛，避免把缺陷伪装成工具失败。

    错误码不进正文：它是给前端分支用的契约，message 已经说清发生了什么，模型多读一个码没有新信息。"""

    try:
        return action()
    except TerminalError as exc:
        content = str(exc).rstrip(".")
        content = f"{content}. {exc.advice}" if exc.advice else f"{content}."
        return tool_error(tool_name, content, status_hint=_STATUS_HINTS.get(type(exc), "终端失败"))
