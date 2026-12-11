"""propose_configuration 工具：把一组配置改动交给用户确认，自己不写任何配置。

与宿主 ``set_setting`` 的对照：清单封闭（条目类型见 ``ProposalItemType``）、改动由用户在卡片上确认、安全设置
（终端权限等）不在清单里。不同在于不挂起：卡片常驻、不挡对话，用户应用后本会话收到一条用户输入
（``<configuration_applied>``，见 ``ConfigurationProposalService``）。需要用户界面，只给侧栏会话。

调用时就按应用时的同一套规则把每项解释一遍：不成立的整体拒绝，让模型改了重提，而不是让用户点开一张注定失败
的卡。同一会话里改到同一目标、还没结局的旧提议随之标为「已被取代」。
"""

from pydantic import TypeAdapter

from app.common.config.logging.logger import log
from app.core.tool.handler.configuration.configuration_args import (
    ConfigurationChange,
    DocumentChange,
    EnvironmentChangeArg,
    MCPServerChange,
    ProposeConfigurationArgs,
    SecretSlotArg,
)
from app.core.tool.results.tool_error import tool_error
from app.core.tool.results.tool_success import tool_success
from app.core.tool.schemas import (
    TOOL_PROPOSE_CONFIGURATION,
    ToolDefinition,
    ToolExecutionContext,
    ToolObservation,
)
from app.core.tool.schemas.tool_grouping import TOOL_GROUP_CONFIGURATION
from app.core.tool.tool_base import HandlerBase
from app.models.configuration_proposal import SecretSlot
from app.models.message_context.message_metadata.tool_message_metadata import ToolResultFacts
from app.service.configuration.proposal.configuration_proposal_service import RequestedItem
from app.service.configuration.proposal.kinds.item_kind import ProposalItemError
from app.service.depends import get_configuration_proposal_service

_CHANGES = TypeAdapter(list[ConfigurationChange])


class ProposeConfigurationTool(HandlerBase):
    name = TOOL_PROPOSE_CONFIGURATION
    description = (
        "Propose changes to cosir's configuration (MCP servers, skills, child agents, instruction documents, "
        "environment settings) for the user to apply. You cannot change configuration "
        "yourself: the user reviews the card, fills in secrets, and applies it; then you receive a "
        "<configuration_applied> message with each item's result. Load the cosir-configuration skill first.\n"
        "- Never put a secret in a change. Declare a secret slot and reference its variable as ${NAME}; the "
        "user types the value into the card and you never see it.\n"
        "- A new proposal for the same target replaces the earlier open one."
    )
    args_model = ProposeConfigurationArgs
    group = TOOL_GROUP_CONFIGURATION

    def execute(
        self,
        title: str,
        changes: list[dict[str, object]],
        secrets: list[dict[str, object]] | None = None,
        *,
        execution_context: ToolExecutionContext,
    ) -> ToolObservation:
        """参数已过准入校验，交到这里的是归一后的 JSON；按参数模型还原成各形状再换成条目。"""
        service = get_configuration_proposal_service()
        parsed = _CHANGES.validate_python(changes)
        try:
            proposal, display_data = service.build(
                execution_context.workspace_root,
                title.strip(),
                [self._requested(change) for change in parsed],
                [
                    SecretSlot(**SecretSlotArg.model_validate(slot).model_dump())
                    for slot in secrets or []
                ],
            )
        except ProposalItemError as exc:
            return tool_error(
                self.name, f"The proposal was not shown: {exc}. Fix it and propose again."
            )
        superseded = service.supersede_open(execution_context.session_id, proposal)
        log.info(
            "configuration_proposed",
            extra={
                "msg": "Agent 提议修改配置",
                "data": {
                    "session_id": execution_context.session_id,
                    "items": [(item.type, item.target) for item in proposal.items],
                    "secrets": len(proposal.secrets),
                    "superseded": superseded,
                },
            },
        )
        content = (
            "The proposal card is shown to the user; nothing changes until they apply it. In a line or two, "
            "tell them what to do on the card (fill in the secrets, then apply), then end your turn; do not "
            "wait or repeat the proposal. When they apply it you receive <configuration_applied>."
        )
        if superseded:
            content += (
                " It replaces your earlier proposal(s): "
                + ", ".join(f'"{t}"' for t in superseded)
                + "."
            )
        return tool_success(
            tool_name=self.name,
            content=content,
            display_data=display_data,
            facts=ToolResultFacts(configuration_proposal=proposal),
        )

    @staticmethod
    def _requested(change: ConfigurationChange) -> RequestedItem:
        """模型写的扁平字段换成条目内容（``payload``）；形状规则在 ``service/configuration/proposal/payloads/``。"""

        if isinstance(change, MCPServerChange):
            config = {
                "name": change.name,
                "transport": change.transport,
                "command": change.command or "",
                "args": change.args,
                "env": {pair.key: pair.value for pair in change.env},
                "url": change.url or "",
                "headers": {pair.key: pair.value for pair in change.headers},
                "enabled": change.enabled,
            }
            return RequestedItem(change.type, change.scope, {"config": config})
        if isinstance(change, DocumentChange):
            return RequestedItem(
                change.type, None, {"document": change.document, "after": change.content}
            )
        if isinstance(change, EnvironmentChangeArg):
            return RequestedItem(change.type, None, {"key": change.key, "after": change.value})
        fields = change.model_dump(mode="json", exclude={"type"})
        scope = fields.pop("scope", None)
        return RequestedItem(change.type, scope, fields)

    def to_definition(self) -> ToolDefinition:
        return ToolDefinition(
            # 卡片画在回复下方（独立产物），待应用时是等用户卡。
            conversation_presentation="standalone",
            name=self.name,
            group=self.group,
            needs_user_surface=True,
            description=self.description,
            handler=self.execute,
            args_model=self.args_model,
            deferred=True,
        )


def build_propose_configuration_definition() -> ToolDefinition:
    return ProposeConfigurationTool().to_definition()
