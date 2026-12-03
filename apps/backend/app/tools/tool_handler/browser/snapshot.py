"""``browser_snapshot``：重新读取标签页当前的内容。"""

from app.core.tool.schemas import (
    TOOL_BROWSER_SNAPSHOT,
    ToolExecutionContext,
    ToolObservation,
)
from app.tools.tool_handler.browser.browser_tool import BrowserTool
from app.tools.tool_handler.browser.rendering import page_observation
from app.tools.tool_models import BrowserSnapshotArgs


class BrowserSnapshotTool(BrowserTool):
    """页面在上次查看之后可能变了（脚本渲染、用户在浏览器面板里操作过），用它重新读。"""

    name = TOOL_BROWSER_SNAPSHOT
    # 中文译文：读取内置浏览器标签页此刻的样子：带 ref 的元素大纲，或纯文字。browser_navigate 已返回整页、
    # browser_act 只返回变化，所以在这些时候用它：页面可能在你之外变了（脚本、用户在浏览器面板里操作）、act 之后要看
    # 整页、只读一部分（视口或查找；筛选出的行带上它们的祖先，正文带所在小节的标题），或接着读被截断的结果。它不等待：
    # 要等某样东西出现，用 browser_act 的 wait_for。这里读文字与结构，页面长什么样用 browser_screenshot。
    description = (
        "Read a built-in browser tab as it is now: an outline of elements with refs, or plain "
        "text. browser_navigate already returns the whole page and browser_act only what changed, "
        "so use this when the page may have changed without you (scripts, the user in the browser "
        "panel), to see the whole page after browser_act, to read part of it (viewport or find; "
        "filtered lines come with their ancestors, or section headings in text), or to continue a "
        "cut-off result. It does not wait: to wait for something to appear, use a browser_act "
        "wait_for action. Read text and structure here; use browser_screenshot for how the page "
        "looks."
    )
    args_model = BrowserSnapshotArgs
    method = "browser.snapshot"

    def execute(
        self,
        tab: str | None,
        format: str,
        scope: str,
        find: str | None,
        from_line: int | None,
        *,
        execution_context: ToolExecutionContext,
    ) -> ToolObservation:
        return self.call(
            execution_context,
            lambda page: page_observation(self.name, page),
            tab=tab,
            format=format,
            scope=scope,
            find=find,
            from_line=from_line,
        )
