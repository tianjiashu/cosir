"""会话的上下文占用：snapshot 顶层 ``contextUsage``，侧栏「上下文」卡读它。"""

from typing_extensions import TypedDict

from app.assistant_transport.state.wire_shape import as_shape, require_int


class ConversationStateTokenUsage(TypedDict):
    """一次模型请求的归一用量，字段与含义同 ``ModelUsage``；厂商没给的明细为 ``None``。"""

    input_tokens: int | None
    output_tokens: int | None
    total_tokens: int | None
    cache_hit_tokens: int | None
    cache_write_tokens: int | None
    cache_miss_tokens: int | None
    reasoning_tokens: int | None


class ConversationStateContextUsage(TypedDict):
    """最近一次仍在上下文里的模型响应：它的用量，与那次请求所用模型的窗口上限。

    属于 Session 而不是 Run：上下文跨 Run 连续，新 Run 开始、挂起或结束都不改变它。两个字段出自同一条
    响应行，中途换模型也不会拿新窗口配旧用量。``windowTotal`` 只在响应行没记下窗口时为 ``None``。
    """

    usage: ConversationStateTokenUsage
    windowTotal: int | None


def validate_context_usage(value: object) -> None:
    """精确校验 ``contextUsage``；``None`` 表示还没有一次报告了用量的响应。

    异常:
        ValueError: 不满足契约。
    """

    if value is None:
        return
    measured = as_shape(value, ConversationStateContextUsage, "snapshot contextUsage")
    require_int(
        measured["windowTotal"], "snapshot contextUsage windowTotal", minimum=1, nullable=True
    )
    usage = as_shape(measured["usage"], ConversationStateTokenUsage, "snapshot contextUsage usage")
    for field, amount in usage.items():
        require_int(amount, f"snapshot contextUsage {field}", minimum=0, nullable=True)
