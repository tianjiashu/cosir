"""配置提议每类条目的内容（``payload``）形状。

它既是工具交来的内容，也是配置提议审阅里编辑器的初值与改动后交回的内容，应用时按同一个模型重新校验，所以用户在编辑器里
改出的不合法值与模型写错的值走同一条拒绝路径（见 ``ProposalItemKind.parse``）。
哪类条目用哪个模型由各个种类的 ``payload_model`` 声明。

每个配置领域的内容形状在同目录各自的文件里；这里是共同基类与几类条目共用的形状（只带名字、带名字与启停）。
"""

from __future__ import annotations

from pydantic import BaseModel, ConfigDict, Field


class ItemPayload(BaseModel):
    """各类条目内容的共同基类：不接受多余字段，模型多写的字段直接拒绝。"""

    model_config = ConfigDict(extra="forbid")


class NamedEnabledPayload(ItemPayload):
    name: str = Field(min_length=1)
    enabled: bool


class NamePayload(ItemPayload):
    name: str = Field(min_length=1)
