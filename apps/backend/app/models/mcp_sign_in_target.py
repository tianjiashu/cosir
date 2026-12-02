"""MCP 工具调用因「需要用户登录」而失败时，要登录的是哪个服务。

挂在失败结果行的 ``ToolResultFacts.mcp_sign_in`` 上，是两个消费方的同一个事实：前端据此在回复下方画需要登录卡
（投影为工具 part 的 ``mcpSignIn``），请求前通知据此在用户登录后告诉 Agent（``notices.request_notices``）。
"""

from typing import Literal

from pydantic import BaseModel, ConfigDict


class MCPSignInTarget(BaseModel):
    """服务在配置里的身份：定义作用域 + 服务名（同 ``ScopedMCPServer`` 的寻址，工作区同名会遮住系统级）。"""

    model_config = ConfigDict(extra="forbid", frozen=True)

    scope: Literal["system", "workspace"]
    server: str

    @property
    def key(self) -> str:
        return f"{self.scope}:{self.server}"
