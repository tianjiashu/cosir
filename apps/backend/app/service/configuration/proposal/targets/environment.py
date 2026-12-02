"""系统 ``.env`` 里的一个键；密钥只比对「有没有值」，原文不进指纹。"""

from __future__ import annotations

from pathlib import Path
from typing import cast

from pydantic import JsonValue

from app.service.configuration.environment.configuration import EnvironmentChange
from app.service.configuration.environment.configuration_service import (
    EnvironmentConfigurationService,
)
from app.service.configuration.environment.field_catalog import ENVIRONMENT_FIELDS
from app.service.configuration.proposal.targets.configuration_target import (
    ConfigurationTarget,
    State,
)


class EnvironmentTarget(ConfigurationTarget):
    """系统 ``.env`` 里的一个键：白名单字段经 ``update``（带取值校验，可清空），其余是用户变量：只由密钥槽写入、
    总有值，``set_user_variables`` 收到空值会拒绝。"""

    def __init__(self, name: str) -> None:
        self.service = EnvironmentConfigurationService()
        self.name = name

    @property
    def descriptor(self) -> dict[str, JsonValue]:
        return {"target": "environment", "root": None, "name": self.name}

    @property
    def lock_path(self) -> Path:
        return self.service.env_file

    def read_state(self) -> State | None:
        return self.service.disk_value(self.name)

    def write_state(self, state: State | None) -> None:
        if self.name in ENVIRONMENT_FIELDS:
            change = (
                EnvironmentChange("clear")
                if state is None
                else EnvironmentChange("replace", str(state))
            )
            self.service.update({self.name: change}, reload_after_write=True)
        else:
            self.service.set_user_variables({self.name: cast(str, state)})

    def comparable(self, state: State | None) -> State | None:
        field = ENVIRONMENT_FIELDS.get(self.name)
        if field is not None and not field.secret:
            return state
        return None if state is None else "<set>"
