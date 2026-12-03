"""终端沙箱放行配置的 HTTP 路由：``/configuration/terminal-sandbox-grants`` 的读取与按字段更新。

规则（校验、合并、平台）都在 ``service/configuration/terminal_sandbox_grants`` 与数据契约里，本模块只做映射。
"""

from __future__ import annotations

from app.api.configuration.errors import ConfigurationErrorMapping
from app.api.schemas.request.TerminalSandboxGrantsUpdateRequest import (
    TerminalSandboxGrantsUpdateRequest,
)
from app.app import app
from app.models.terminal_sandbox_grants import TerminalSandboxGrants
from app.service.configuration.terminal_sandbox_grants import read_grants, update_grants


@app.get("/configuration/terminal-sandbox-grants", response_model=TerminalSandboxGrants)
def get_terminal_sandbox_grants() -> TerminalSandboxGrants:
    """配置原样内容；本机能否落实看沙箱能力 ``GET /terminal/sandbox`` 的 ``grants_supported``。"""
    with ConfigurationErrorMapping():
        return read_grants()


@app.patch("/configuration/terminal-sandbox-grants", response_model=TerminalSandboxGrants)
def update_terminal_sandbox_grants(
    payload: TerminalSandboxGrantsUpdateRequest,
) -> TerminalSandboxGrants:
    with ConfigurationErrorMapping():
        return update_grants(payload.changes())
