"""Session 级命令的 wire schema：发送消息与 HITL 决定（撤回、取消等命令没有请求体）。

命令只对 Session（路径中的 ``session_id``）或消息（路径中的 ``message_id``）寻址，不携带 run_id：Run
身份由后端按 Session 的最新 Run 解析。wire 字段沿用 camelCase；``SendMessageRequest.to_run_command``
把消息正文映射为领域命令，发起配置字段由应用服务直接读取。
"""

from typing import Any, Literal

from pydantic import BaseModel, ConfigDict, Field

from app.assistant_transport.request.assistant_user_message import (
    AssistantImagePart,
    AssistantTextPart,
    AssistantUserMessage,
)
from app.models.enums.reasoning_effort import ReasoningEffort
from app.models.run.run_command import RunCommand


class SendMessageRequest(BaseModel):
    """发送消息；``queue`` 只表达用户意图（⌘回车「加入队列」），并入时机由后端结合 Session 阶段判定：
    等用户回答或有终端审批时仍立即处理（见 ``SessionActor.user_input_delivery``）。

    发起配置随消息携带，只在这条消息开新 Run 时生效（见 ``RunLaunch``）。
    """

    model_config = ConfigDict(extra="forbid")

    message: AssistantUserMessage
    # 模型名由后端配置事实读取，请求只携带配置身份。
    modelConfigId: str = Field(min_length=1)
    reasoningEffort: ReasoningEffort | None = None
    queue: bool = False
    # 前端乐观消息的 id：存进展示绑定，快照里原样带回，前端据此对账（见 ``UserInputPresentation``）。
    clientMessageId: str = Field(min_length=1, max_length=128)

    def to_run_command(self) -> RunCommand:
        """text part 按出现顺序用换行连成胶囊正文；图片只携带已上传附件 id。"""

        return RunCommand(
            text="\n".join(
                part.text for part in self.message.parts if isinstance(part, AssistantTextPart)
            ),
            image_asset_ids=list(
                dict.fromkeys(
                    part.image.removeprefix("cosir-attachment://")
                    for part in self.message.parts
                    if isinstance(part, AssistantImagePart)
                )
            ),
            client_message_id=self.clientMessageId,
        )


class DecisionRequest(BaseModel):
    """对一次等待用户决定的工具调用（HITL）作出决定；调用由路径里的 ``tool_call_id`` 寻址。

    ``data`` 是工具声明的结构化回答（``ToolDefinition.decision_model``），这里只收原样 JSON，
    形状由决定入口按工具校验（400 ``DECISION_DATA_INVALID``）。
    """

    model_config = ConfigDict(extra="forbid")

    decision: Literal["approve", "reject"]
    feedback: str | None = None
    data: dict[str, Any] | None = None


class ProposalHereRequest(BaseModel):
    """「在这里做」一张提议卡：后端在提议所在的会话里发出一条「在这里做」的用户消息，发起配置同发送。

    消息正文由后端按提议标题写，请求只带这条消息开新 Run 时用的配置；不做乐观消息，消息随快照推送出现。
    """

    model_config = ConfigDict(extra="forbid")

    modelConfigId: str = Field(min_length=1)
    reasoningEffort: ReasoningEffort | None = None
