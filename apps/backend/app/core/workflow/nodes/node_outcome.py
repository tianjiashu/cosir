"""节点交给 workflow 的结局：下一步去哪个节点（:func:`route_state`），或驱动已停（:class:`RunStopped`）。"""

from __future__ import annotations

from typing import Any

from app.core.workflow.execution_state.react_route import ReactRoute


def route_state(step_count: int, next_node: ReactRoute) -> dict[str, Any]:
    return {"step_count": step_count, "next_node": next_node}


class RunStopped(Exception):
    """协作取消的退出信号；节点负责取消收口，workflow 结束驱动，不作为执行失败。"""
