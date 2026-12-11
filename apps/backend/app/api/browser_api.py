"""内置浏览器 HTTP 接口：用户在面板里新开标签前，取宿主需要的标签上下文。

标签本身归宿主（``window.cosirHost.browser``），后端只提供宿主不知道的事实；解析规则与 Agent 路径
共用 ``app.tools.client_tools.browser.runtime.tab_context``。
"""

from app.api.errors.not_found import session_not_found
from app.api.schemas.response.BrowserContextResponse import BrowserContextResponse
from app.app import app
from app.tools.client_tools.browser.runtime.tab_context import BrowserTabContext


@app.get("/sessions/{session_id}/browser-context", response_model=BrowserContextResponse)
def get_browser_context(session_id: int) -> BrowserContextResponse:
    """返回该 Session 的标签上限、下载目录与显示会话；Session 不存在时 404。"""

    with session_not_found():
        context = BrowserTabContext.for_session(session_id)
    return BrowserContextResponse.from_domain(context)
