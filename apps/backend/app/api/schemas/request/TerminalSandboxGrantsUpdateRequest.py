"""终端沙箱放行配置的按字段更新请求：只带用户改过的字段，没带的保留文件里的现值。"""

from pydantic import BaseModel, ConfigDict


class TerminalSandboxGrantsUpdateRequest(BaseModel):
    """取值规则不在这里重复，合并后由 ``TerminalSandboxGrants`` 统一校验。"""

    model_config = ConfigDict(extra="forbid")

    mach_services: list[str] | None = None
    unix_sockets: list[str] | None = None
    localhost: bool | None = None
    apple_events: bool | None = None

    def changes(self) -> dict[str, object]:
        return self.model_dump(exclude_unset=True)
