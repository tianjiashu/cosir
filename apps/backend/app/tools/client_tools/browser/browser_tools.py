"""内置浏览器这一族的全部工具，登记进 ``CLIENT_TOOLS``（``app.tools.tool_registration``）。"""

from app.tools.client_tools.browser.act import BrowserActTool
from app.tools.client_tools.browser.browser_tool import BrowserTool
from app.tools.client_tools.browser.evaluate import BrowserEvaluateTool
from app.tools.client_tools.browser.logs import BrowserLogsTool
from app.tools.client_tools.browser.navigate import BrowserNavigateTool
from app.tools.client_tools.browser.screenshot import BrowserScreenshotTool
from app.tools.client_tools.browser.snapshot import BrowserSnapshotTool
from app.tools.client_tools.browser.tabs import BrowserTabsTool

BROWSER_TOOLS: tuple[BrowserTool, ...] = (
    BrowserNavigateTool(),
    BrowserSnapshotTool(),
    BrowserActTool(),
    BrowserScreenshotTool(),
    BrowserTabsTool(),
    BrowserLogsTool(),
    BrowserEvaluateTool(),
)
