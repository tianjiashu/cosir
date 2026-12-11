"""客户端工具的公用流程，用一个与浏览器无关的工具验证：新工具只声明参数、时限与怎么写结果。"""

from __future__ import annotations

from concurrent.futures import Future
from pathlib import Path
from typing import Any

import pytest
from pydantic import BaseModel

from app.core.tool.results.tool_success import tool_success
from app.core.tool.schemas import ToolExecutionContext, ToolObservation
from app.core.tool.validation.arguments import validate_tool_arguments
from app.service import depends as service_depends
from app.tools.client_tools.client_tool import ClientTool
from app.tools.client_tools.errors import TOOL_UNSUPPORTED, HostCallError
from app.tools.tool_models.call_intent import intent_field
from app.core.tool.tool_placement import ToolPlacement


class _GreetArgs(BaseModel):
    name: str
    shout: bool | None = None
    intent: str = intent_field()


class _GreetTool(ClientTool):
    name = "demo_greet"
    description = "Greet someone on the user's device."
    group = "demo"
    args_model = _GreetArgs
    placement = ToolPlacement.activity()
    timeout_seconds = 3

    def render(
        self, result: Any, arguments: dict[str, Any], execution_context: ToolExecutionContext
    ) -> ToolObservation:
        return tool_success(self.name, f"{arguments['name']}: {result['reply']}")


class _Link:
    def __init__(self, outcome: object) -> None:
        self.outcome = outcome
        self.params: dict[str, Any] = {}

    def submit_tool(self, name: str, params: dict[str, Any], meta: dict[str, Any]) -> Future[Any]:
        self.params = params
        future: Future[Any] = Future()
        if isinstance(self.outcome, BaseException):
            future.set_exception(self.outcome)
        else:
            future.set_result(self.outcome)
        return future


def _run(monkeypatch: pytest.MonkeyPatch, outcome: object) -> tuple[_Link, ToolObservation]:
    link = _Link(outcome)
    monkeypatch.setattr(service_depends, "get_host_link", lambda: link)
    context = ToolExecutionContext(
        session_id=7,
        workspace_id=1,
        workspace_root=Path("."),
        step_id="s",
        run_id=1,
        turn=1,
        tool_call_id="call-1",
    )
    # 与执行器一样：按注册定义校验，再展开成关键字参数调用 handler。
    definition = _GreetTool().to_definition().normalized()
    validated = validate_tool_arguments(
        {"name": "Ada", "shout": None, "intent": "打个招呼"},
        definition.parameters_schema,
        definition.args_model,
    )
    assert validated.ok, validated.error
    return link, definition.handler(**validated.arguments, execution_context=context)


def test_a_declared_tool_runs_without_any_shared_code_of_its_own(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    link, observation = _run(monkeypatch, {"reply": "hello"})

    assert (observation.status, observation.content) == ("success", "Ada: hello")
    # 意图只服务展示，不发给客户端；未给的参数为 null。
    assert link.params == {
        "name": "demo_greet",
        "session_id": 7,
        "arguments": {"name": "Ada", "shout": None},
        "context": {},
        "timeout_ms": 3_000,
    }


def test_shared_failures_need_no_wording_from_the_tool(monkeypatch: pytest.MonkeyPatch) -> None:
    _, observation = _run(monkeypatch, HostCallError(TOOL_UNSUPPORTED, "not provided"))

    assert observation.status == "error"
    assert "does not support this action" in observation.content
