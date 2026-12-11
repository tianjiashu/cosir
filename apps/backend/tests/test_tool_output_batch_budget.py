"""同批调用均分结果篇幅：份额在执行前定好、写进每个调用的执行上下文，各工具在自己那一次截断里裁到它。

回归的是「一条模型响应同时发起很多调用，每条都卡在单条上限内，合起来一次塞满上下文」。
"""

from __future__ import annotations

import asyncio
from dataclasses import replace
from pathlib import Path
from types import SimpleNamespace

import pytest
from PIL import Image
from terminal_test_support import ReadyWorker, make_service, start

import app.tools.tool_handler.file.reader.read_file_image as read_file_image
from app.common.config.constant import Constant
from app.core.tool.execute import full_output_file as full_output_file_module
from app.core.tool.execute import tool_executor as tool_executor_module
from app.core.tool.execute.full_output_file import FullOutputFile
from app.core.tool.execute.tool_executor import ToolExecutor
from app.core.tool.execute.tool_output_budget import ToolOutputBudget
from app.core.tool.schemas import ToolCall, ToolExecutionContext, ToolObservation
from app.core.tool.schemas.request_tools import RequestTools
from app.core.tool.tool_registry import ToolRegistry
from app.core.workflow.cancel.run_cancellation_registry import cancellation_registry
from app.core.workflow.execution_state.react_execution_state import ReactExecutionState
from app.core.workflow.execution_state.react_route import ReactRoute
from app.core.workflow.execution_state.tool_batch import ToolBatch
from app.core.workflow.message_queue.session_message import (
    RunLaunch,
    SessionMessage,
    UserInputBody,
)
from app.core.workflow.nodes import tools_node
from app.models.message_context.message_metadata.user_message_metadata import UserInputPresentation
from app.models.session.session_extra import SessionExtra
from app.service.attachment.attachment_service import AttachmentService
from app.service.configuration.skills.catalog import SkillCatalog
from app.tools.terminal_runtime.command.command_output import CommandOutput
from app.tools.terminal_runtime.command.execution_result import ExecutionResult
from app.tools.terminal_runtime.command.running_command import RunningCommand
from app.tools.tool_handler.file.read_file import ReadFileTool
from app.tools.tool_handler.terminal.command_conclusion import CommandConclusion
from tests.runtime_context_stub import install_runtime_singletons, runtime_stub
from tests.tool_output_support import truncated_artifact_path

pytestmark = pytest.mark.usefixtures("skip_request_reconcile")

_SHARE = 4_000  # 均分到下限时每个调用的上限


@pytest.mark.parametrize(
    ("call_count", "expected"),
    [
        (1, Constant.Tools.MAX_OUTPUT_CHARS),
        (4, Constant.Tools.MAX_OUTPUT_CHARS),
        (5, Constant.Tools.MAX_BATCH_OUTPUT_CHARS // 5),
        (10, Constant.Tools.MAX_BATCH_OUTPUT_CHARS // 10),
        (100, Constant.Tools.MIN_OUTPUT_CHARS),
    ],
)
def test_share_is_the_batch_limit_split_between_calls_within_bounds(
    call_count: int, expected: int
) -> None:
    assert ToolOutputBudget.per_call(call_count) == expected


def test_every_call_in_a_batch_runs_with_the_batch_share(monkeypatch: pytest.MonkeyPatch) -> None:
    budgets: list[int] = []

    def run_call(_rc, call, _step_id, _loop, _admitted, _visible, _batch, budget, _turn, _approved):
        budgets.append(budget)
        return ToolObservation(
            tool_name="read_file", status="success", tool_call_id=call.call_id, content="ok"
        )

    runtime = runtime_stub(
        session=SimpleNamespace(id=3, extra=SessionExtra()),
        run=SimpleNamespace(id=4, session_id=3, terminal_permission_mode="request_approval"),
        tool_definitions={"read_file": SimpleNamespace(name="read_file", user_decision=False)},
    )
    monkeypatch.setattr(tools_node, "_runtime_context", lambda: runtime)
    monkeypatch.setattr(
        tools_node, "_message_context", lambda: SimpleNamespace(visible_result_facts=tuple, current_turn=1)
    )
    install_runtime_singletons(runtime)
    monkeypatch.setattr(tools_node, "_execute_call", run_call)
    calls = [
        {"id": f"call-{i}", "type": "function", "function": {"name": "read_file", "arguments": "{}"}}
        for i in range(8)
    ]
    state = ReactExecutionState(step_count=1, next_node=ReactRoute.TOOLS, batch=ToolBatch(calls=calls))

    asyncio.run(tools_node._tools_node(state))

    assert budgets == [ToolOutputBudget.per_call(8)] * 8
    assert sum(budgets) <= Constant.Tools.MAX_BATCH_OUTPUT_CHARS


def _context(root: Path, budget: int) -> ToolExecutionContext:
    return ToolExecutionContext(
        session_id=1,
        workspace_id=1,
        workspace_root=root,
        step_id="step-1",
        run_id=1, turn=1,
        output_budget_chars=budget,
    )


def test_generic_budget_cuts_to_the_call_share_and_saves_the_whole(tmp_path: Path) -> None:
    content = "".join(f"line {i:05d}\n" for i in range(2_000))

    result = ToolOutputBudget().apply(
        ToolObservation(tool_name="t", status="success", content=content), _context(tmp_path, _SHARE)
    )

    assert len(result.content or "") <= _SHARE
    assert Path(truncated_artifact_path(result.content)).read_text(encoding="utf-8") == content


def test_read_file_pages_within_the_call_share(tmp_path: Path) -> None:
    (tmp_path / "big.txt").write_text("".join(f"row {i:05d}\n" for i in range(5_000)), "utf-8")

    result = ReadFileTool().execute(
        path="big.txt", limit=2_000, execution_context=_context(tmp_path, _SHARE)
    )

    content = result.content or ""
    assert len(content) <= _SHARE
    # 在整行处停下并给出续读位置，而不是被通用预算挖掉中段（那样会算作没读全）。
    assert content.splitlines()[-1].startswith("[stopped at the character budget; continue with offset=")


def test_terminal_output_is_cut_once_to_the_call_share(tmp_path: Path) -> None:
    raw = "".join(f"step {i:05d} ok\n" for i in range(3_000))
    output = CommandOutput(session_id=1, model_budget_chars=CommandConclusion.output_budget(_SHARE))
    output.feed(raw.encode())
    output.finish()
    summary = output.summary()

    content = (
        CommandConclusion.of_execution(
            ExecutionResult(end="exited", exit_code=0), summary, (), {}, budget_chars=_SHARE
        )
        .to_observation()
        .content
        or ""
    )

    assert len(content) <= _SHARE
    # 只有命令自己的那一份全文：结果已在份额内，通用预算不会再截一次、套出第二份文件。
    assert Path(summary.full_output_path).read_text(encoding="utf-8") == raw
    result = ToolOutputBudget().apply(
        ToolObservation(tool_name="execute_terminal", status="success", content=content),
        _context(tmp_path, _SHARE),
    )
    assert result.content == content


def test_terminal_read_renders_within_the_call_share() -> None:
    command = RunningCommand(command_id="call-1", command="build", shell_kind="sh", cwd="/w")
    command.feed([f"compiling module {i:05d}" for i in range(2_000)], "")

    result = command.read(is_cancelled=lambda: False, budget_chars=_SHARE, tail=1_000)

    assert len(result.text) <= _SHARE
    assert "compiling module 01999" in result.text


def test_calls_that_yield_to_new_input_do_not_enlarge_the_share_of_those_that_ran(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """份额在执行前按整批定：中途让位的调用不执行，但已执行的那个仍按整批调用数分到份额。"""
    budgets: list[int] = []
    runtime = runtime_stub()
    message = SessionMessage.of(
        UserInputBody(
            text="changed",
            launch=RunLaunch(model_config_id="test/m1"),
            presentation=UserInputPresentation(text="changed"),
        ),
        message_id=10,
    )

    def run_call(_rc, call, _step_id, _loop, _admitted, _visible, _batch, budget, _turn, _approved):
        budgets.append(budget)
        runtime.mailbox.post(message)
        return ToolObservation(tool_name="read_file", status="success", tool_call_id=call.call_id)

    install_runtime_singletons(runtime)
    monkeypatch.setattr(tools_node, "_runtime_context", lambda: runtime)
    monkeypatch.setattr(
        tools_node, "_message_context", lambda: SimpleNamespace(visible_result_facts=tuple, current_turn=1)
    )
    monkeypatch.setattr(tools_node, "_execute_call", run_call)
    monkeypatch.setattr(tools_node, "emit", lambda _event: None)
    calls = [
        {"id": f"call-{i}", "type": "function", "function": {"name": "read_file", "arguments": "{}"}}
        for i in range(8)
    ]

    patch = asyncio.run(
        tools_node._tools_node(
            ReactExecutionState(step_count=1, next_node=ReactRoute.TOOLS, batch=ToolBatch(calls=calls))
        )
    )

    assert budgets == [ToolOutputBudget.per_call(8)]
    assert [o.status for o in patch["batch"].observations] == ["success"] + ["cancelled"] * 7


def _gate_context(root: Path, budget: int) -> ToolExecutionContext:
    return replace(_context(root, budget), session_id=_GATE_SESSION, tool_call_id="call-gate")


_GATE_SESSION = 9_301


def test_gate_denial_is_cut_to_the_call_share(tmp_path: Path) -> None:
    executor = ToolExecutor(ToolRegistry([ReadFileTool().to_definition()]))
    budget = 120

    observation = executor.execute(
        ToolCall(tool_name="read_file", arguments='{"path": 3}', call_id="call-gate"),
        execution_context=_gate_context(tmp_path, budget),
        request_tools=RequestTools(schemas=(), admitted=frozenset({"read_file"})),
    )

    assert observation.status == "error"
    assert len(observation.content or "") <= budget
    assert observation.facts is not None and observation.facts.content_truncated


def test_call_cancelled_before_start_is_cut_to_the_call_share(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setattr(tool_executor_module, "emit", lambda _event: pytest.fail("不该发 running"))
    executor = ToolExecutor(ToolRegistry([ReadFileTool().to_definition()]))
    budget = 80  # 比取消说明短：证明这条结果也走了按份额的那道截断
    cancellation_registry.request_cancel(_GATE_SESSION, "user")
    try:
        observation = executor.execute(
            ToolCall(tool_name="read_file", arguments='{"path": "x.txt"}', call_id="call-gate"),
            execution_context=_gate_context(tmp_path, budget),
            request_tools=RequestTools(schemas=(), admitted=frozenset({"read_file"})),
        )
    finally:
        cancellation_registry.consume(_GATE_SESSION)

    assert observation.status == "cancelled"
    assert len(observation.content or "") <= budget
    assert observation.facts is not None and observation.facts.content_truncated


def test_unsaved_full_output_tells_the_model_how_to_get_the_rest(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    def failing_open(*_args: object, **_kwargs: object) -> object:
        raise OSError("disk full")

    monkeypatch.setattr(full_output_file_module, "open", failing_open, raising=False)
    content = "".join(f"line {i:05d}\n" for i in range(2_000))

    result = ToolOutputBudget().apply(
        ToolObservation(tool_name="t", status="success", content=content), _context(tmp_path, _SHARE)
    )

    assert len(result.content or "") <= _SHARE
    assert FullOutputFile.UNAVAILABLE in (result.content or "")
    assert truncated_artifact_path(result.content) == ""


def test_image_read_is_not_affected_by_a_small_share(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    attachments = AttachmentService.__new__(AttachmentService)
    attachments._workspaces = SimpleNamespace(
        get_workspace=lambda _workspace_id: SimpleNamespace(root_path=str(tmp_path))
    )
    monkeypatch.setattr(read_file_image, "AttachmentService", lambda: attachments)
    Image.new("RGB", (16, 10), (10, 120, 200)).save(tmp_path / "a.png", format="PNG")
    context = replace(_context(tmp_path, _SHARE), tool_call_id="call-img")

    observation = ToolOutputBudget().apply(
        ReadFileTool().execute("a.png", context), context
    )

    assert observation.status == "success"
    assert len(observation.images) == 1
    assert observation.display_data["kind"] == "image-read"
    assert not (observation.facts and observation.facts.content_truncated)


def test_changed_reads_note_stays_within_its_reserve_at_the_smallest_share(tmp_path: Path) -> None:
    """份额压到下限时，提醒 + 帧 + 命令输出仍不超过份额：提醒再长也裁在预留之内。"""
    raw = "".join(f"step {i:05d} ok\n" for i in range(3_000))
    output = CommandOutput(session_id=1, model_budget_chars=CommandConclusion.output_budget(_SHARE))
    output.feed(raw.encode())
    output.finish()
    # 路径很长：提醒必须裁在预留之内，否则挤爆份额。
    changed = [(f"src/{'deeply/' * 40}module_{i:03d}.py", None) for i in range(40)]

    content = (
        CommandConclusion.of_execution(
            ExecutionResult(end="exited", exit_code=0), output.summary(), changed, {}, budget_chars=_SHARE
        )
        .to_observation()
        .content
        or ""
    )

    assert len(content) <= _SHARE
    assert "This command changed or removed files you read earlier" in content
    assert "step 02999 ok" in content  # 尾部（结论所在）没被提醒挤掉


def test_prefill_observation_renders_within_the_call_share(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    service, workers = make_service(monkeypatch, worker_type=ReadyWorker)
    terminal_session_id = start(service, tmp_path)
    # 填入后的观察只带最近 40 行：每行够长，40 行才超出份额。
    rows = [f"previous output line {i:05d} " + "x" * 300 for i in range(39)] + ["$ "]
    workers[0].screen(rows, cursor=(39, 2), size=(40, 400))
    workers[0].prompt(cwd="/w")

    result = service.require(terminal_session_id, 1).prefill(
        "echo hi", run_id=1, tool_call_id="call-prefill", budget_chars=_SHARE
    )

    assert result.prefilled == "echo hi"
    assert len(result.text) <= _SHARE
    assert "input prefill `echo hi`" in result.text


def test_skill_body_is_cut_to_the_call_share_and_points_at_the_original(tmp_path: Path) -> None:
    directory = tmp_path / "ws" / ".agents" / "skills" / "big"
    directory.mkdir(parents=True)
    body = "".join(f"step {i:05d}: do the thing carefully\n" for i in range(2_000))
    (directory / "SKILL.md").write_text(
        f"---\nname: big\ndescription: 大 Skill\n---\n\n{body}", encoding="utf-8"
    )

    text = SkillCatalog.visible_from(tmp_path / "ws").load_enabled("big").for_model(_SHARE)

    assert len(text) <= _SHARE
    assert str((directory / "SKILL.md").resolve()) in text
    assert text.startswith('Skill "big".')
