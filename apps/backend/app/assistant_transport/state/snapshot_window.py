"""完整快照的历史窗口：只把最近一段消息发给前端，更早的按页取。

后端工作副本始终保存完整历史，投影与增量协议都不感知窗口；这里只在完整快照离开后端（HTTP 读取、
attach 首帧、重新发布）时裁剪，以及按位置切出更早的一页。窗口与页的起点都往前对齐到回合的第一条消息：
一个回合（用户输入加回复，或没有用户输入开头的一条回复）不被切开，窗口里总有最新回合的输入（可撤回、可恢复）。
"""

from __future__ import annotations

from typing import cast

from typing_extensions import TypedDict

from app.assistant_transport.state.conversation_state_message import ConversationStateMessage
from app.assistant_transport.state.conversation_state_snapshot import ConversationStateSnapshot
from app.common.config.constant import Constant
from app.models.errors.request_rejected import RejectionKind, RequestRejected


class HistoryPageStale(RequestRejected):
    """要的那一页已经不在：客户端的窗口来自已被替换的完整快照（如撤回），页位置失效，前端整体重读。"""

    code = "HISTORY_STALE"
    kind = RejectionKind.CONFLICT

    def __init__(self, end: int, length: int) -> None:
        super().__init__(
            "对话已更新，请重新加载更早的消息",
            diagnostic=f"history page end {end} is beyond the current history ({length})",
        )


class HistoryPage(TypedDict):
    """``messages`` 是完整历史里 ``[messageOffset, end)`` 的一段；``revision`` 是读取时已发布到的帧号。"""

    messages: list[ConversationStateMessage]
    messageOffset: int
    revision: int


def window_snapshot(state: ConversationStateSnapshot) -> ConversationStateSnapshot:
    """返回只带最近一段消息的浅拷贝；``state`` 必须是完整历史（``messageOffset`` 为 0）。"""

    messages = state["messages"]
    start = _turn_start(messages, len(messages) - Constant.Transport.HISTORY_WINDOW_MESSAGES)
    if start == 0:
        return state
    return cast(
        ConversationStateSnapshot,
        {**state, "messages": messages[start:], "messageOffset": start},
    )


def history_page(
    messages: list[ConversationStateMessage], end: int, revision: int
) -> HistoryPage:
    """完整历史中 ``end`` 之前的一页。

    异常:
        HistoryPageStale: ``end`` 超出当前历史。
    """

    if end > len(messages):
        raise HistoryPageStale(end, len(messages))
    start = _turn_start(messages, end - Constant.Transport.HISTORY_WINDOW_MESSAGES)
    return HistoryPage(messages=messages[start:end], messageOffset=start, revision=revision)


def _turn_start(messages: list[ConversationStateMessage], start: int) -> int:
    """把起点往前移到它所在回合的第一条消息。按回合号认，不找 user 消息：来信开出的回合只有一条回复，
    往前找 user 消息会把一长串这样的回合整段拖进窗口。"""

    if start <= 0:
        return 0
    turn = messages[start]["turn"]
    while start > 0 and messages[start - 1]["turn"] == turn:
        start -= 1
    return start
