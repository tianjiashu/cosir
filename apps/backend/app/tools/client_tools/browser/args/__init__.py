"""内置浏览器工具的输入契约。

模型可见说明只来自字段描述：schema 生成边界会剥离模型级 description，类 docstring 只服务
源码阅读，不能当作投递渠道。标签归属取自执行上下文，模型不能指定别的 Session；``tab`` 只在
本 Session 的标签之间选择。

这些模型也是宿主的参数契约：``scripts/export_client_tool_contract.py`` 把 ``model_json_schema()``
导出到 ``apps/desktop/electron/main/client-tools/contract.json``，宿主按它校验进程边界上的参数
（守卫测试核对导出文件与模型一致）。JSON Schema 表达不了的跨字段规则
（``model_validator``）只在这里，宿主信任后端已校验过。

一个工具一个模块；动作族的十个变体在 :mod:`.actions`，跨工具共用的字段约束在 :mod:`._shared`。
"""

from app.tools.client_tools.browser.args.act import BrowserActArgs
from app.tools.client_tools.browser.args.evaluate import BrowserEvaluateArgs
from app.tools.client_tools.browser.args.logs import BrowserLogsArgs
from app.tools.client_tools.browser.args.navigate import BrowserNavigateArgs
from app.tools.client_tools.browser.args.screenshot import BrowserScreenshotArgs
from app.tools.client_tools.browser.args.snapshot import BrowserSnapshotArgs
from app.tools.client_tools.browser.args.tabs import BrowserTabsArgs

__all__ = [
    "BrowserActArgs",
    "BrowserEvaluateArgs",
    "BrowserLogsArgs",
    "BrowserNavigateArgs",
    "BrowserScreenshotArgs",
    "BrowserSnapshotArgs",
    "BrowserTabsArgs",
]
