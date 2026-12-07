"""发给另一个会话的消息的入队前准备：主人交代的工作与 Agent 消息，产出待入队的 ``SessionMessage``。

两种都是纯文本：不解析附件与图片 token，也不带图片。只校验发起配置与非空，不写库、不入队、不创建 Run。
一律 ``immediate``：没有人替 Agent 点「立即发送」。发起配置由调用方给全（多数直接沿用目标会话现成的
``launch``），这里不补默认值。
"""

from app.core.workflow.message_queue.session_message import (
    AgentMessageBody,
    RunLaunch,
    SessionMessage,
    UserInputBody,
)
from app.models.errors.input_errors import UserInputRejectedError
from app.models.message_context.conversation_input import InputOrigin, MessageSource
from app.service.depends import get_model_config_service


def prepare_assignment(text: str, *, origin: InputOrigin, launch: RunLaunch) -> SessionMessage:
    """主人交代的工作（委派方给子 Agent 的任务与追加、提议方给子会话的任务说明）：带来源的用户输入。

    异常:
        UserInputRejectedError: 模型配置不存在、不支持所选推理强度，或正文为空。
    """
    _check(text, launch)
    return SessionMessage.of(UserInputBody.assignment(text, origin=origin, launch=launch))


def prepare_agent_message(text: str, *, source: MessageSource, launch: RunLaunch) -> SessionMessage:
    """Agent 消息（会话之间的普通消息）。

    异常:
        UserInputRejectedError: 模型配置不存在、不支持所选推理强度，或正文为空。
    """
    _check(text, launch)
    return SessionMessage.of(AgentMessageBody(text=text, source=source, launch=launch))


def _check(text: str, launch: RunLaunch) -> None:
    get_model_config_service().check_launch_config(launch.model_config_id, launch.reasoning_effort)
    if not text.strip():
        raise UserInputRejectedError("EMPTY_INPUT", "发给另一个会话的消息正文为空")
