"""输出预算的测试辅助：读截断标记里的全文路径，以及按指定正文上限跑 ``ToolOutputBudget``。"""

import re
from dataclasses import replace
from pathlib import Path

from app.core.tool.execute.tool_output_budget import ToolOutputBudget
from app.core.tool.schemas import ToolExecutionContext, ToolObservation

_LOCATION = re.compile(r"full output: (.+?)\] \.\.\.")


def truncated_artifact_path(content: str | None) -> str:
    """截断标记里完整原文的落盘路径；没截断或未落盘（``FullOutputFile.UNAVAILABLE``）时为空串。"""

    match = _LOCATION.search(content or "")
    return match.group(1) if match else ""


class BudgetAt:
    """按给定正文上限跑通用输出预算：生产里上限来自执行上下文（``output_budget_chars``），测试在这里指定。"""

    def __init__(self, max_chars: int) -> None:
        self._max_chars = max_chars

    def apply(
        self, observation: ToolObservation, context: ToolExecutionContext | None
    ) -> ToolObservation:
        context = context or ToolExecutionContext(
            session_id=1, workspace_id=1, workspace_root=Path("."), step_id="step-1", run_id=1, turn=1
        )
        return ToolOutputBudget().apply(
            observation, replace(context, output_budget_chars=self._max_chars)
        )
