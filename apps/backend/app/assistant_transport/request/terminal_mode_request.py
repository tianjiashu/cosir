"""切换 Session 终端权限的 wire schema。"""

from pydantic import BaseModel, ConfigDict

from app.models.terminal_permissions import TerminalPermissionMode


class TerminalModeRequest(BaseModel):
    """切换会话的终端权限；取值与默认值见 ``TerminalPermissionMode`` 与沙箱能力。"""

    model_config = ConfigDict(extra="forbid")

    mode: TerminalPermissionMode
