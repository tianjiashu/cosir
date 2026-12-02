"""一次配置提议（``propose_configuration``）与用户对它的结局。

提议是 Agent 交给用户确认的一组配置改动（条目）加上需要用户亲手填写的密钥槽；随提议调用的结果行持久化
（``ToolResultFacts.configuration_proposal``），是应用时唯一读取的来源——卡片展示数据只服务 UI，不当事实读。
用户的结局事后才发生，记在同一行 metadata 的 ``configuration_outcome``（与 ``start_session`` 提议的
``proposal_outcome`` 同一种做法），规则在 ``service/configuration/proposal/``。

密钥值从不出现在这里：槽只记用途与要写进哪个变量，值随应用命令直接交给服务写进本机配置。
"""

from typing import Literal

from pydantic import BaseModel, ConfigDict, JsonValue

ProposalScope = Literal["system", "workspace"]
ProposalItemType = Literal[
    "mcp_server",
    "mcp_server_enabled",
    "mcp_server_delete",
    "agent",
    "agent_delete",
    "document",
    "skill_import",
    "skill_enabled",
    "environment",
]
ProposalAction = Literal["add", "modify", "delete", "enable", "disable"]
# 结局状态：``needs_login`` 已写入、还有服务等用户登录授权；其余是终态。「应用中」只是前端命令进行中的暂态。
ProposalState = Literal["needs_login", "applied", "dismissed", "superseded"]
ItemResult = Literal["applied", "applied_edited", "skipped", "stale", "failed"]
ItemVerification = Literal["verified", "needs_login", "failed"]


class ProposalItem(BaseModel):
    """提议里的一项改动。

    身份在提议时定下、之后只读：``identity`` 是目标的描述（``ConfigurationTarget.descriptor``，导入 Skill 没有
    目标，为 ``None``），``before_fingerprint`` 是提议时目标状态的指纹。应用、过期判定、登录收尾、取代都按它们，
    不从（用户可能改过的）``payload`` 现推——用户在卡片上只能改内容、不能改身份。

    ``payload`` 只放业务内容（按 ``type`` 的形状见 ``service/configuration/proposal/payloads/``），也是工作台编辑器
    的初值；``preview`` 是只给界面看的事实（文档原文与增删行数、环境字段原值、导入的元数据与冲突关系），应用时
    只有导入的冲突处理方式取自这里（提议时定下的，不取用户回传）。``secret_slots`` 是这一项引用到的密钥槽 id。
    """

    model_config = ConfigDict(extra="forbid", frozen=True)

    id: str
    type: ProposalItemType
    action: ProposalAction
    scope: ProposalScope | None
    target: str
    payload: dict[str, JsonValue]
    preview: dict[str, JsonValue] = {}
    secret_slots: tuple[str, ...] = ()
    identity: dict[str, JsonValue] | None
    before_fingerprint: str | None


class SecretSlot(BaseModel):
    """一个要用户亲手填写的密钥：写进系统 ``.env`` 的用户变量 ``variable``，配置里以 ``${variable}`` 引用。"""

    model_config = ConfigDict(extra="forbid", frozen=True)

    id: str
    label: str
    hint: str | None
    help_url: str | None
    variable: str


class ConfigurationProposal(BaseModel):
    model_config = ConfigDict(extra="forbid", frozen=True)

    title: str
    items: tuple[ProposalItem, ...]
    secrets: tuple[SecretSlot, ...]

    def item(self, item_id: str) -> ProposalItem:
        """按 id 取条目；不存在时 ``KeyError``（应用命令里出现了提议之外的条目）。"""
        for item in self.items:
            if item.id == item_id:
                return item
        raise KeyError(item_id)

    def secret(self, slot_id: str) -> SecretSlot:
        for slot in self.secrets:
            if slot.id == slot_id:
                return slot
        raise KeyError(slot_id)


class ProposalItemOutcome(BaseModel):
    """一项的结局；``message`` 是给用户与模型看的一句话（验证结果或失败原因），不含密钥。"""

    model_config = ConfigDict(extra="forbid", frozen=True)

    id: str
    result: ItemResult
    verification: ItemVerification | None = None
    message: str | None = None
    edited_fields: tuple[str, ...] = ()


class ConfigurationProposalOutcome(BaseModel):
    """用户对一次提议的结局。"""

    model_config = ConfigDict(extra="forbid", frozen=True)

    state: ProposalState
    items: tuple[ProposalItemOutcome, ...] = ()

    @property
    def open(self) -> bool:
        """还能被应用（没有任何结局）的提议不会有本对象；``needs_login`` 已写入、只差收尾。"""
        return self.state == "needs_login"


class ConfigurationApplied(BaseModel):
    """应用消息的展示绑定：用户侧画成一行「你应用了配置」，点它定位到提议卡；模型读的仍是正文。"""

    model_config = ConfigDict(extra="forbid", frozen=True)

    tool_call_id: str
    title: str
    applied: int
    failed: int
    needs_login: int
