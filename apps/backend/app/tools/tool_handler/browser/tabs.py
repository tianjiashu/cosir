"""``browser_tabs``：列出、切换、关闭本 Session 的标签页。"""

from app.core.tool.results.tool_success import tool_success
from app.core.tool.schemas import (
    TOOL_BROWSER_TABS,
    ToolExecutionContext,
    ToolObservation,
)
from app.tools.tool_handler.browser.browser_tool import BrowserTool
from app.tools.tool_handler.browser.rendering import tabs_text
from app.tools.tool_models import BrowserTabsArgs


class BrowserTabsTool(BrowserTool):
    """新开标签不在这里：``browser_navigate`` 的 ``new_tab``，开的同时就有页面可看。"""

    name = TOOL_BROWSER_TABS
    # 中文译文：管理本会话的内置浏览器标签页。当前标签是 tab 为 null 的浏览器调用所用的标签；关掉它后，
    # 剩下的标签里最近打开的那个成为当前标签。每个操作都返回操作之后的标签列表：id、标题、URL，并标出当前标签、
    # 用户开的标签（用户可能正在用，没被要求就别动）与还有操作未结束的标签。本会话只能有几个标签：复用或关掉
    # 已有标签，不要一直开新的；新开标签用 browser_navigate 的 new_tab。
    description = (
        "Manage this session's built-in browser tabs. The current tab is the one browser calls "
        "use when tab is null; closing it makes the most recently opened remaining tab current. "
        "Every action returns the resulting tab list: id, title, URL, and marks for current, "
        "opened by the user (they may be using it; leave it alone unless asked), or an "
        "unfinished operation. A session holds only a few tabs: reuse or close tabs rather than "
        "opening more; to open one use browser_navigate with new_tab."
    )
    args_model = BrowserTabsArgs
    method = "browser.tabs"

    def execute(
        self, action: str, tab: str | None, *, execution_context: ToolExecutionContext
    ) -> ToolObservation:
        return self.call(
            execution_context,
            lambda tabs: tool_success(self.name, tabs_text(tabs, action, tab)),
            action=action,
            tab=tab,
        )
