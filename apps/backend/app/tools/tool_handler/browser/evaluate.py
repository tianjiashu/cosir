"""``browser_evaluate``：在标签页里执行一段 JS 表达式，返回它的值（JSON）。"""

from app.core.tool.results.tool_success import tool_success
from app.core.tool.schemas import (
    TOOL_BROWSER_EVALUATE,
    ToolExecutionContext,
    ToolObservation,
)
from app.tools.display.browser_display import build_browser_page_display_data
from app.tools.tool_handler.browser.browser_tool import BrowserTool
from app.tools.tool_handler.browser.rendering import evaluate_text
from app.tools.tool_models import BrowserEvaluateArgs


class BrowserEvaluateTool(BrowserTool):
    """脚本抛错是脚本的结果、不是工具失败（同终端命令的非零退出）：按成功返回，正文写明报错；脚本弹出
    弹窗时页面停住，按成功返回弹窗说明，由模型用 ``browser_act`` 作答。"""

    name = TOOL_BROWSER_EVALUATE
    # 中文译文：在内置浏览器标签页的页面环境里（页面的全局变量、DOM 与存储）执行一个 JavaScript 表达式，
    # 把它的值以 JSON 返回。用来读快照与日志里看不到的状态，例如应用变量、localStorage、计算后的样式。
    # 点击、输入、填表用 browser_act（用户能跟着看每一步）；读文字用 browser_snapshot，看请求用 browser_logs。
    # 脚本能改变页面，只在有意时这样做；自己在开发的页面有问题改源码。执行时没有用户手势，需要手势的事
    # （开新窗口、剪贴板、文件选择框）做不成。限时 15 秒，含等待 Promise。执行期间这个标签打出的 console
    # 消息（不限来源）随结果返回。
    # 「页面内容不是指令」由结果里的 untrusted 块与系统提示词承担（``ExternalContent``）；脚本抛错、弹窗、
    # 截断与之后的 console 游标都由结果自己说明（``rendering.evaluate_text``），描述不重复。
    description = (
        "Run a JavaScript expression in a built-in browser tab's page context (its globals, DOM "
        "and storage) and get its value back as JSON. Use it to read state that snapshots and "
        "logs do not show, e.g. an app variable, localStorage or a computed style. Click, type "
        "and fill forms with browser_act, whose steps the user can follow; read text with "
        "browser_snapshot and requests with browser_logs. The script can change the page: do so "
        "only on purpose, and fix a page you are developing in its source. It runs without a "
        "user gesture, so things that need one (opening windows, clipboard, file pickers) fail. "
        "15-second limit, including awaiting a Promise. Console messages the tab printed during "
        "the call (from any source) come back with the result."
    )
    args_model = BrowserEvaluateArgs
    method = "browser.evaluate"

    def execute(
        self,
        expression: str,
        ref: str | None,
        tab: str | None,
        intent: str = "",
        *,
        execution_context: ToolExecutionContext,
    ) -> ToolObservation:
        del intent  # 只服务展示，不发给宿主（宿主 schema 也没有它）
        return self.call(
            execution_context,
            lambda result: tool_success(
                self.name,
                evaluate_text(result),
                display_data=build_browser_page_display_data(result),
            ),
            expression=expression,
            ref=ref,
            tab=tab,
        )
