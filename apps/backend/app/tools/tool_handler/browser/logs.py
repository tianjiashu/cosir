"""``browser_logs``：读标签页的控制台消息或网络请求，用于调试页面。"""

from app.core.tool.results.tool_success import tool_success
from app.core.tool.schemas import (
    TOOL_BROWSER_LOGS,
    ToolExecutionContext,
    ToolObservation,
)
from app.tools.display.browser_display import build_browser_page_display_data
from app.tools.tool_handler.browser.browser_tool import BrowserTool
from app.tools.tool_handler.browser.rendering import logs_text
from app.tools.tool_models import BrowserLogsArgs


class BrowserLogsTool(BrowserTool):
    """日志缓冲在宿主、按标签记，后端不保存；页面结果里的 ``new_logs`` 计数提示模型何时来读。"""

    name = TOOL_BROWSER_LOGS
    # 中文译文：读内置浏览器标签页的控制台消息（含未捕获的错误）或网络请求，用来调试页面：看它打印过、请求过
    # 什么；查看页面此刻的状态改用 browser_evaluate。页面结果报出新的错误或失败请求时，在这里不带 since 读，
    # 用 level 或 failed_only 筛。每个标签跨导航保留最近的条目（条数上限在宿主 ``tab-log.ts``，不写进描述免得漂移）；
    # 过长的消息与地址会被截断。跨站 iframe 与 worker 的请求不记录。Fetch 与 XHR 的文本响应在请求结束时采下（页面停在
    # 弹窗时等弹窗答完），导航后仍可读；列出的请求各自标出正文的状态。
    description = (
        "Read a built-in browser tab's console messages (uncaught errors included) or network "
        "requests, to debug the page: what it logged or requested; inspect its current state with "
        "browser_evaluate instead. When a page result reports new errors or failed requests, read "
        "them here without since, filtered with level or failed_only. Each tab keeps its latest "
        "entries across navigations; long messages and URLs are cut. Requests from cross-site "
        "iframes and workers are not logged. Text "
        "responses of Fetch and XHR requests are captured when the request ends, or after a "
        "pausing dialog is answered, and stay readable after navigating; listed requests show "
        "each body's state."
    )
    args_model = BrowserLogsArgs
    method = "browser.logs"

    def execute(
        self,
        kind: str,
        since: int | None,
        level: str | None,
        failed_only: bool,
        pattern: str | None,
        limit: int,
        body: int | None,
        tab: str | None,
        *,
        execution_context: ToolExecutionContext,
    ) -> ToolObservation:
        return self.call(
            execution_context,
            lambda result: tool_success(
                self.name, logs_text(result), display_data=build_browser_page_display_data(result)
            ),
            kind=kind,
            since=since,
            level=level,
            failed_only=failed_only,
            pattern=pattern,
            limit=limit,
            body=body,
            tab=tab,
        )
