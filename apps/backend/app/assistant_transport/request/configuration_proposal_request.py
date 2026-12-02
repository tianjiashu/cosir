"""配置提议卡的命令请求：应用（带勾选、改动与密钥）与登录授权后的收尾。

两者都可能发出一条用户输入（「你应用了配置」），所以和「在这里做」一样带这条输入开新 Run 时用的配置。密钥值只在
``secrets`` 里随这次请求到达，服务写进本机配置后即丢弃，请求体不进日志。
"""

from typing import Any

from pydantic import BaseModel, ConfigDict, Field

from app.models.enums.reasoning_effort import ReasoningEffort


class ProposalItemSelection(BaseModel):
    model_config = ConfigDict(extra="forbid")

    id: str = Field(min_length=1)
    # ``None``：用户没改，用提议里的内容。
    payload: dict[str, Any] | None = None


class ApplyConfigurationRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")

    items: list[ProposalItemSelection]
    secrets: dict[str, str] = Field(default_factory=dict)
    modelConfigId: str = Field(min_length=1)
    reasoningEffort: ReasoningEffort | None = None


class FinishConfigurationRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")

    modelConfigId: str = Field(min_length=1)
    reasoningEffort: ReasoningEffort | None = None
