"""工具 metadata 到卡片字段的唯一转换，不读取正文、注册表或业务数据库。"""

from copy import deepcopy
from typing import NotRequired, TypedDict

from app.assistant_transport.state.conversation_state_background import (
    project_background_work,
)
from app.assistant_transport.state.conversation_state_deliverable import project_deliverables
from app.assistant_transport.state.conversation_state_part import (
    ConversationBackgroundWork,
    ConversationDeliverable,
)
from app.models.enums.tool_call_status import ToolCallEventStatus
from app.models.message_context.message_metadata.tool_message_metadata import ToolMessageMetadata
from app.models.session.session_proposal import SessionProposalOutcome


class ToolResultFields(TypedDict):
    status: ToolCallEventStatus
    cancelReason: str | None
    awaitingUser: bool
    displayData: dict[str, object] | None
    background: NotRequired[ConversationBackgroundWork]
    deliverables: NotRequired[list[ConversationDeliverable]]
    createdFiles: NotRequired[list[ConversationDeliverable]]
    proposalOutcome: NotRequired[SessionProposalOutcome]
    configurationOutcome: NotRequired[dict[str, object]]
    mcpSignIn: NotRequired[dict[str, str]]


def project_tool_result(metadata: ToolMessageMetadata) -> ToolResultFields:
    """实时状态与冷重建采用同一取消原因口径和关联信息，返回副本避免污染持久事实。

    ``awaitingUser`` 按 metadata 计算：占位行 ``pending`` 且不是后台占位，就是「等你操作」（HITL 等
    用户决定）。每次都显式写，决定到达时自然清回 ``False``。实时投影的行
    恒属当前 Run、在上下文里；冷重建另按行级规则 ``SessionContextRecord.awaits_user``
    纠正继承副本与撤回移出的行。
    """
    fields = ToolResultFields(
        status=metadata.status,
        cancelReason=metadata.cancel_reason if metadata.status == "cancelled" else None,
        awaitingUser=metadata.awaiting_decision,
        displayData=deepcopy(metadata.display_data),
    )
    # 只在有记录时写入：不带记录的事件不能把 part 上已有的记录清掉。
    if metadata.background is not None:
        fields["background"] = project_background_work(metadata.background)
    if metadata.facts is not None and metadata.facts.deliverables is not None:
        fields["deliverables"] = project_deliverables(metadata.facts.deliverables)
    if metadata.facts is not None and metadata.facts.created_files is not None:
        fields["createdFiles"] = project_deliverables(metadata.facts.created_files)
    if metadata.proposal_outcome is not None:
        fields["proposalOutcome"] = metadata.proposal_outcome
    if metadata.configuration_outcome is not None:
        fields["configurationOutcome"] = metadata.configuration_outcome.model_dump(mode="json")
    if metadata.facts is not None and metadata.facts.mcp_sign_in is not None:
        fields["mcpSignIn"] = metadata.facts.mcp_sign_in.model_dump(mode="json")
    return fields
