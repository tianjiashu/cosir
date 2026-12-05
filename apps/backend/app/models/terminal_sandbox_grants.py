"""终端沙箱的用户放行：配置文件、HTTP、命令策略与模型通知共用的数据形状。

放行让请求批准模式下的命令不经批准就能和这些本机目标通信，沙箱的文件与外网边界不变。
只来自系统级用户配置（``service/configuration/terminal_sandbox_grants``）：workspace 配置随仓库共享，
恶意仓库不能借它给自己提权；Agent 也不能提议放行。
"""

from __future__ import annotations

import re
from typing import Self

from pydantic import BaseModel, ConfigDict, field_validator

from app.common.host_platform import HostPlatform

_MACH_SERVICE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9._-]*\*?$")
# 系统服务成百上千，通配会一次放开大半个系统；需要时按全名逐个放行（如剪贴板 com.apple.pasteboard.1）。
_SYSTEM_SERVICE_PREFIX = "com.apple."


class TerminalSandboxGrants(BaseModel):
    """一份放行。字段与 Worker 的 ``SandboxGrants`` wire 一一对应。

    ``unix_sockets`` 的条目可写 ``${VAR}``（如每次登录都会变的 ``${SSH_AUTH_SOCK}``），命令启动时才
    展开并解析成真实路径；落进命令策略的已全部展开。
    """

    model_config = ConfigDict(extra="forbid", frozen=True)

    mach_services: tuple[str, ...] = ()
    unix_sockets: tuple[str, ...] = ()
    localhost: bool = False
    apple_events: bool = False

    @field_validator("mach_services")
    @classmethod
    def _valid_mach_services(cls, names: tuple[str, ...]) -> tuple[str, ...]:
        for name in names:
            if not _MACH_SERVICE.fullmatch(name):
                raise ValueError(f"服务名不合法：{name}（字母、数字、点、下划线与连字符，通配只能是末尾的 *）")
            if name.endswith("*") and (
                "." not in name or name.lower().startswith(_SYSTEM_SERVICE_PREFIX)
            ):
                raise ValueError(f"通配过宽：{name}（至少带一段域名，系统服务 com.apple.* 只能按全名放行）")
        return tuple(dict.fromkeys(names))

    @field_validator("unix_sockets")
    @classmethod
    def _valid_unix_sockets(cls, paths: tuple[str, ...]) -> tuple[str, ...]:
        for path in paths:
            if not (path.startswith("/") or path.startswith("${")):
                raise ValueError(f"socket 路径须为绝对路径或以 ${{变量}} 开头：{path}")
        return tuple(dict.fromkeys(paths))

    @property
    def empty(self) -> bool:
        return not (self.mach_services or self.unix_sockets or self.localhost or self.apple_events)

    def in_effect(self) -> Self:
        """这台机器上真正生效的放行：落实不了的平台（``HostPlatform.sandbox_grants_enforceable``）上一律为空，
        不让人以为已经放行。"""
        return self if HostPlatform.current().sandbox_grants_enforceable else type(self)()
