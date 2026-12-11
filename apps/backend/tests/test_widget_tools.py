"""卡片工具：画得出来才给用户看，画不出来把原因交给模型；修改从模型看得见的最近一版接着改。"""

from __future__ import annotations

import base64
import io
from concurrent.futures import Future
from pathlib import Path
from typing import Any

import pytest
from PIL import Image

from app.core.tool.schemas import ToolExecutionContext, ToolObservation
from app.core.tool.validation.arguments import validate_tool_arguments
from app.models.message_context.message_metadata.tool_message_metadata import ToolResultFacts
from app.models.reply_widget import ReplyWidget
from app.service import depends as service_depends
from app.tools.client_tools.errors import DEADLINE_EXCEEDED, UNAVAILABLE, HostCallError
from app.tools.client_tools.widget.edit_widget import EditWidgetTool
from app.tools.client_tools.widget.show_widget import ShowWidgetTool

pytestmark = pytest.mark.usefixtures("backend_env")

_CODE = "<p>旧文字</p><p>别的</p>"


def _png() -> str:
    buffer = io.BytesIO()
    Image.new("RGB", (40, 20), "white").save(buffer, "PNG")
    return "data:image/png;base64," + base64.b64encode(buffer.getvalue()).decode()


def _result(**overrides: Any) -> dict[str, Any]:
    return {
        "ok": True, "blank": False, "errors": [], "width": 736, "height": 120, "image": _png(), **overrides,
    }


class _Link:
    """宿主链路替身：记下每次请求，按给定结果答复。"""

    def __init__(self, outcome: object) -> None:
        self.outcome = outcome
        self.calls: list[dict[str, Any]] = []

    def submit_tool(self, name: str, params: dict[str, Any], meta: dict[str, Any]) -> Future[Any]:
        self.calls.append(params)
        future: Future[Any] = Future()
        if isinstance(self.outcome, BaseException):
            future.set_exception(self.outcome)
        else:
            future.set_result(self.outcome)
        return future


def _context(*versions: ReplyWidget) -> ToolExecutionContext:
    return ToolExecutionContext(
        session_id=7, workspace_id=1, workspace_root=Path("."), step_id="s", run_id=1, turn=1,
        tool_call_id="call-1",
        visible_facts=tuple(ToolResultFacts(widget=version) for version in versions),
    )


def _run(
    monkeypatch: pytest.MonkeyPatch,
    tool: ShowWidgetTool | EditWidgetTool,
    arguments: dict[str, Any],
    outcome: object,
    context: ToolExecutionContext,
) -> tuple[_Link, ToolObservation]:
    link = _Link(outcome)
    monkeypatch.setattr(service_depends, "get_host_link", lambda: link)
    definition = tool.to_definition().normalized()
    validated = validate_tool_arguments(arguments, definition.parameters_schema, definition.args_model)
    assert validated.ok, validated.error
    return link, definition.handler(**validated.arguments, execution_context=context)


def _show(monkeypatch: pytest.MonkeyPatch, outcome: object, *versions: ReplyWidget) -> tuple[_Link, ToolObservation]:
    arguments = {"title": "流程", "widget_code": _CODE}
    return _run(monkeypatch, ShowWidgetTool(), arguments, outcome, _context(*versions))


def _edit(
    monkeypatch: pytest.MonkeyPatch, edits: list[dict[str, str]], *versions: ReplyWidget, title: str = "流程"
) -> tuple[_Link, ToolObservation]:
    arguments = {"title": title, "edits": edits}
    return _run(monkeypatch, EditWidgetTool(), arguments, _result(), _context(*versions))


def _version(code: str = _CODE, *, rendered: bool = True, title: str = "流程") -> ReplyWidget:
    return ReplyWidget(title=title, code=code, rendered=rendered)


def test_a_rendered_widget_is_recorded_with_its_screenshot(monkeypatch) -> None:
    link, observation = _show(monkeypatch, _result())

    assert observation.status == "success"
    assert link.calls[0]["arguments"] == {"title": "流程", "widget_code": _CODE}
    # 模型拿到截图自己核对；用户的卡片记着同一张图，加载不出来时显示它。
    assert len(observation.images) == 1
    assert observation.facts is not None and observation.facts.widget is not None
    widget = observation.facts.widget
    assert (widget.code, widget.rendered, widget.height) == (_CODE, True, 120)
    assert widget.screenshot


@pytest.mark.parametrize(
    ("result", "expected"),
    [
        ({"errors": [{"kind": "error", "message": "x is not defined", "line": 3}]}, "x is not defined (line 3)"),
        ({"blank": True}, "it is blank"),
        ({"errors": [{"kind": "resource", "message": "Failed to load chart.js"}]}, "Failed to load chart.js"),
    ],
)
def test_a_widget_that_fails_to_render_is_kept_for_fixing_but_not_shown(monkeypatch, result, expected) -> None:
    _, observation = _show(monkeypatch, _result(ok=False, **result))

    assert observation.status == "error"
    assert expected in (observation.content or "")
    assert "the user does not see it" in (observation.content or "")
    # 报错时画到哪一步也给模型看。
    assert len(observation.images) == 1
    assert observation.facts is not None and observation.facts.widget is not None
    assert (observation.facts.widget.rendered, observation.facts.widget.code) == (False, _CODE)


def test_a_script_that_never_ends_is_the_widgets_problem(monkeypatch) -> None:
    _, observation = _show(monkeypatch, HostCallError(DEADLINE_EXCEEDED, "too slow"))

    assert observation.status == "error"
    assert "did not finish rendering" in (observation.content or "")
    assert observation.facts is not None and observation.facts.widget is not None


def test_a_missing_desktop_app_is_not_blamed_on_the_widget(monkeypatch) -> None:
    _, observation = _show(monkeypatch, HostCallError(UNAVAILABLE, "not connected"))

    assert "The desktop app is not available" in (observation.content or "")
    assert observation.facts is None


def test_repeated_failures_tell_the_model_to_stop(monkeypatch) -> None:
    failed = _version(rendered=False)
    broken = _result(ok=False, blank=True)

    _, second = _show(monkeypatch, broken, failed)
    assert "Fix the cause with edit_widget" in (second.content or "")
    _, third = _show(monkeypatch, broken, failed, failed)
    assert "Explain it in text instead" in (third.content or "")
    # 中间画出来过就从头数；别的卡片的失败不算在它头上。
    _, after_success = _show(monkeypatch, broken, failed, failed, _version())
    assert "Explain it in text instead" not in (after_success.content or "")
    other = _version(rendered=False, title="另一张")
    _, unrelated = _show(monkeypatch, broken, other, other)
    assert "Explain it in text instead" not in (unrelated.content or "")


def test_an_unusable_screenshot_does_not_fail_the_widget(monkeypatch) -> None:
    _, observation = _show(monkeypatch, _result(image="data:image/png;base64,AAAA"))

    assert observation.status == "success"
    assert observation.images == ()
    assert "No screenshot is available" in (observation.content or "")


def test_an_edit_renders_the_latest_version_with_the_changes(monkeypatch) -> None:
    link, observation = _edit(
        monkeypatch,
        [{"old_string": "旧文字", "new_string": "新文字"}, {"old_string": "<p>别的</p>", "new_string": ""}],
        _version("<p>更早的一版 旧文字</p>"),
        # 上一版没画出来，模型正是在改它。
        _version(_CODE, rendered=False),
    )

    # 客户端只认一种工具：收到的就是一张完整的卡片。
    assert link.calls[0]["name"] == "show_widget"
    assert link.calls[0]["arguments"] == {"title": "流程", "widget_code": "<p>新文字</p>"}
    assert (observation.tool_name, observation.status) == ("edit_widget", "success")


@pytest.mark.parametrize(
    ("edits", "reason"),
    [
        ([{"old_string": "没有这段", "new_string": "x"}], "edit 1 could not be applied: its old_string is not in"),
        ([{"old_string": "<p>", "new_string": "x"}], "occurs 2 times"),
        # 第二处失败时第一处也不生效。
        ([{"old_string": "旧文字", "new_string": "a"}, {"old_string": "旧文字", "new_string": "b"}], "edit 2"),
        ([{"old_string": _CODE, "new_string": " "}], "leave the widget empty"),
        ([{"old_string": "旧文字", "new_string": "长" * 60_001}], "over the 60000 limit"),
    ],
)
def test_an_edit_that_cannot_be_applied_changes_nothing(monkeypatch, edits, reason) -> None:
    link, observation = _edit(monkeypatch, edits, _version())

    assert observation.status == "error"
    assert reason in (observation.content or "") and "Nothing was changed" in (observation.content or "")
    assert link.calls == []
    assert observation.facts is None


def test_editing_an_unknown_widget_names_the_existing_ones(monkeypatch) -> None:
    link, observation = _edit(monkeypatch, [{"old_string": "a", "new_string": "b"}], _version(), title="不存在")

    assert 'existing: "流程"' in (observation.content or "")
    assert link.calls == []


@pytest.mark.parametrize("arguments", [{"title": " ", "widget_code": "<p>x</p>"}, {"title": "a", "widget_code": "\n"}])
def test_blank_arguments_are_rejected_before_rendering(arguments) -> None:
    definition = ShowWidgetTool().to_definition().normalized()
    assert not validate_tool_arguments(arguments, definition.parameters_schema, definition.args_model).ok
