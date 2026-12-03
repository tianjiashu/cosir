"""模型写下的原始工具参数串（assistant 消息里那段 JSON）的两种解码：严格的给业务，容错的给展示。

两条规则放在一起，是因为「什么算合法参数」只能有一个答案：业务入口（``call_arguments``）据严格解码判定
调用是否成立；展示方（流式投影、冷重建、会话观测页）要容错展示未完成或非法的参数，但不能伪造出一份
看起来可执行的参数。模型供应层原样保存参数串、不解析（可能是半截 JSON）。
"""

import json
from typing import Any


def _reject_json_constant(value: str) -> None:
    """工具参数必须为标准 JSON，不能把 NaN/Infinity 传入执行或 UI。"""
    raise ValueError(f"{value} is not valid JSON")


def decode_tool_arguments(arguments: str) -> dict[str, Any]:
    """解码完整工具参数；格式不合法或顶层非对象时抛 ValueError，消息是给模型看的原因短语，由边界决定拒绝方式。"""
    try:
        value = json.loads(arguments, parse_constant=_reject_json_constant)
    except json.JSONDecodeError as exc:
        raise ValueError(f"not valid JSON ({exc.msg} at character {exc.pos})") from exc
    if not isinstance(value, dict):
        raise ValueError("arguments must be a JSON object")
    return value


def display_arguments(arguments: str) -> dict[str, Any]:
    """UI 以 raw_arguments 展示未完成/非法参数，不伪造可执行参数。"""
    try:
        return decode_tool_arguments(arguments)
    except ValueError:
        return {"raw_arguments": arguments}
