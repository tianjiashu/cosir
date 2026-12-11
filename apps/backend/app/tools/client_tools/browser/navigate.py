"""``browser_navigate``：在内置浏览器里打开地址或做历史导航，返回导航后的页面快照。"""

from typing import Any

from app.core.tool.schemas import (
    TOOL_BROWSER_NAVIGATE,
    ToolExecutionContext,
    ToolObservation,
)
from app.tools.client_tools.browser.args import BrowserNavigateArgs
from app.tools.client_tools.browser.browser_tool import BrowserTool
from app.tools.client_tools.browser.rendering import page_observation


class BrowserNavigateTool(BrowserTool):
    """Session 还没有标签时由宿主新开一个；返回快照，模型不必再调 ``browser_snapshot``。"""

    name = TOOL_BROWSER_NAVIGATE
    # 中文译文：在内置浏览器的标签里打开页面，或后退、前进、刷新。在给定的标签或当前标签里加载（替换它的页面）；
    # new_tab 或本会话还没有标签时新开一个；加载所在的标签成为当前标签。等页面加载完，返回带 ref 的页面快照，
    # 之后通常不必再调 browser_snapshot；页头给出 HTTP 状态码，404 之类的错误页照常作为页面返回、不算失败。
    # 只想改视口或深浅色时，配合 action reload 传入。
    description = (
        "Open a page in a built-in browser tab, or go back, forward or reload. Loads in the given "
        "tab or the current one, replacing its page, or in a new tab with new_tab or when this "
        "session has none; that tab becomes current. Waits for the page to load and returns its "
        "snapshot with refs, so you rarely need browser_snapshot afterwards; the header gives the "
        "HTTP status, and an error page such as a 404 comes back as a page, not a failure. To "
        "change only the viewport or color scheme, pass them with action reload."
    )
    args_model = BrowserNavigateArgs
    timeout_seconds = 60

    def render(
        self, result: Any, arguments: dict[str, Any], execution_context: ToolExecutionContext
    ) -> ToolObservation:
        return page_observation(self.name, result)
