"""可增量追加的文本 part 契约。"""

from typing import Literal, NotRequired

from typing_extensions import TypedDict

TextPartStatus = Literal["running", "completed"]


class ConversationStateTextPart(TypedDict):
    """可增量追加的文本 part。

    表达一条消息中可流式追加的纯文本片段，status 标记当前增量阶段。
    """

    type: Literal["text"]
    text: str
    sourceSequence: NotRequired[int]
    # 只在是最终回复时出现、值恒为 ``True``：实时投影在 Run 完成时置上，冷重建同样只给最终回复写。
    finalReply: NotRequired[bool]
    status: NotRequired[TextPartStatus]
