"""对话快照的比较：实时镜像与冷重建、重启前后应一致的部分，以及第一处差异的定位。"""

from __future__ import annotations

import json


def first_diff(a, b, path: str = "") -> str:
    """返回第一处差异的路径与两边的值；完全相同时为空串。"""
    if type(a) is not type(b):
        return f"{path}: {a!r} | {b!r}"
    if isinstance(a, dict):
        for k in sorted(set(a) | set(b)):
            d = first_diff(a.get(k), b.get(k), f"{path}.{k}")
            if d:
                return d
    elif isinstance(a, list):
        if len(a) != len(b):
            return f"{path}: len {len(a)} | {len(b)}"
        for i, (x, y) in enumerate(zip(a, b, strict=False)):
            d = first_diff(x, y, f"{path}[{i}]")
            if d:
                return d
    elif a != b:
        return f"{path}: {a!r} | {b!r}"
    return ""


def comparable(state: dict) -> dict:
    """实时镜像与冷重建应一致的部分：消息、Run 状态与标题（去掉瞬时的模型阶段与耗时）。"""
    messages = json.loads(json.dumps(state["messages"]))
    for m in messages:
        if m.get("outcome"):
            m["outcome"].pop("durationMs", None)
    activity = state.get("activity") or {}
    return {"messages": messages, "status": activity.get("status"), "title": state.get("title")}
