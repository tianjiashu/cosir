"""snapshot ``lineage`` 组的 Transport 契约：会话之间的来源与开出关系。"""

from typing import NotRequired

from typing_extensions import TypedDict

from app.assistant_transport.state.conversation_state_activity import (
    ConversationStateLaunch,
    validate_launch,
)
from app.assistant_transport.state.wire_shape import (
    as_shape,
    require_int,
    require_list,
    require_non_empty_str,
    require_str,
)


class ConversationStartedSession(TypedDict):
    """一次 ``start_session`` 提议开出的会话：提议卡按 ``toolCallId`` 找到自己，开过就显示「打开」。"""

    toolCallId: str
    sessionId: int


class ConversationStateFork(TypedDict):
    sourceSessionId: int
    sourceTitle: str
    initialLaunch: ConversationStateLaunch


class ConversationStateStartedBy(TypedDict):
    """本会话是按哪个会话的提议开出的：投影自 ``SessionExtra.started_by``（创建后不变）；``title`` 是开出时的快照。"""

    sessionId: int
    title: str | None


class ConversationStateLineage(TypedDict):
    """会话之间的来源与开出关系。

    ``fork``（从哪分叉）与 ``startedBy``（由谁的提议开出）投影自本会话的 ``SessionExtra``，创建后不变，
    只在冷重建时写入；``startedSessions``（本会话的提议开出了谁）的唯一事实源在被开出的那一方
    （``SessionExtra.started_by``），见 ``ConversationStateService.refresh_started_sessions``。
    """

    fork: NotRequired[ConversationStateFork]
    startedBy: NotRequired[ConversationStateStartedBy]
    startedSessions: list[ConversationStartedSession]


def validate_lineage(value: object) -> None:
    """精确校验 snapshot 的 ``lineage`` 组；已接受的提议每次调用至多一条（卡片按 ``toolCallId`` 找自己）。

    异常:
        ValueError: 不满足契约。
    """

    lineage = as_shape(value, ConversationStateLineage, "snapshot lineage")
    if "fork" in lineage:
        _validate_fork(lineage["fork"])
    if "startedBy" in lineage:
        started_by = as_shape(
            lineage["startedBy"], ConversationStateStartedBy, "snapshot startedBy"
        )
        require_int(started_by["sessionId"], "snapshot startedBy sessionId", minimum=1)
        require_str(started_by["title"], "snapshot startedBy title", nullable=True)
    calls: set[str] = set()
    for item in require_list(lineage["startedSessions"], "snapshot startedSessions"):
        started = as_shape(item, ConversationStartedSession, "snapshot started session")
        require_non_empty_str(started["toolCallId"], "snapshot started session toolCallId")
        require_int(started["sessionId"], "snapshot started session sessionId", minimum=1)
        if started["toolCallId"] in calls:
            raise ValueError("snapshot startedSessions toolCallId must be unique")
        calls.add(started["toolCallId"])


def _validate_fork(value: object) -> None:
    fork = as_shape(value, ConversationStateFork, "snapshot fork")
    require_int(fork["sourceSessionId"], "snapshot fork sourceSessionId", minimum=0)
    require_str(fork["sourceTitle"], "snapshot fork sourceTitle")
    validate_launch(fork["initialLaunch"])
