"""内置浏览器工具族的共同部分：标签上下文、浏览器错误码的解释与注册属性。"""

from __future__ import annotations

from dataclasses import asdict
from typing import Any, ClassVar

from app.core.tool.schemas import ToolExecutionContext, ToolObservation
from app.core.tool.schemas.tool_grouping import TOOL_GROUP_BROWSER
from app.tools.client_tools.browser.errors import browser_error_observation
from app.tools.client_tools.browser.runtime.tab_context import BrowserTabContext
from app.tools.client_tools.client_tool import ClientTool
from app.tools.client_tools.errors import HostCallError


class BrowserTool(ClientTool):
    group: ClassVar[str] = TOOL_GROUP_BROWSER
    # 浏览器一族只在网页任务里用、定义合计最大，延迟加载。合计超过一条工具结果的上限，一次 ``select:``
    # 全选时 ``tool_search`` 只交付放得下的整条定义，其余点名、要用时再取。
    deferred: ClassVar[bool] = True

    def client_context(self, execution_context: ToolExecutionContext) -> dict[str, Any]:
        """标签上限、下载目录与显示会话（见 ``tab_context``）。

        宿主每次都据此刷新上限（页面自己开出的标签没有请求可带，按最近一次请求的上限算），下载目录与显示会话
        只在这次请求新建标签时用。
        """

        return asdict(BrowserTabContext.for_tool_call(execution_context))

    def render_error(self, error: HostCallError) -> ToolObservation:
        return browser_error_observation(self.name, error)
