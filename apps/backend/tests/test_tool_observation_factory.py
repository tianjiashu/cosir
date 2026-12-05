"""ToolObservation 工厂：模型正文与 UI 展示数据隔离，以及等待（占位）的推导与落库往返。"""

import pytest

from app.core.tool.results.tool_error import tool_error
from app.core.tool.results.tool_success import tool_success
from app.core.tool.schemas import AwaitDecision, AwaitMessages, RunInBackground, ToolObservation
from app.core.tool.schemas.tool_names import TOOL_EDIT_FILE
from app.core.workflow.execution_state.tool_batch import ToolBatch
from app.models.message_context.message_metadata.tool_message_metadata import BackgroundWork


def test_success_keeps_ui_and_internal_data_separate() -> None:
    """成功观察只把显式 display_data 写入 UI 通道，不混入观察的其它字段。"""

    data = {"kind": "file-changes", "files": [{"path": "a.py"}]}
    observation = tool_success(
        "write_file",
        "file_write",
        "updated a.py",
        display_data=data,
    )

    assert observation.display_data == data
    assert set(observation.display_data) == {"kind", "files"}
    assert "content" not in observation.display_data
    assert "status" not in observation.display_data


def test_error_carries_no_ui_text() -> None:
    """失败在调用行上只是一个标志：展示数据里没有失败说明，原因只进模型通道；只有真实发生的部分结果才有展示数据。"""

    failed = tool_error("execute_terminal", "command failed. Fix the command.")
    assert failed.display_data is None
    assert failed.content == "command failed. Fix the command."
    partial = tool_error(
        TOOL_EDIT_FILE, "partly applied.", partial_display={"kind": "file-changes", "changes": []}
    )
    assert partial.display_data == {"kind": "file-changes", "changes": []}


# 目的：三种等待互斥，挂起与否由它推导；批次随执行状态落库，读回必须还原成同一种。潜在缺陷：判别键丢了，
# 「等决定」读回变成「等消息」，决定入口找不到它；或后台占位被当成要挂起。
@pytest.mark.parametrize(
    ("waiting", "suspend", "awaiting_decision", "has_background"),
    [
        (None, False, False, False),
        (AwaitDecision(), True, True, False),
        (AwaitMessages(), True, False, False),
        (
            RunInBackground(BackgroundWork(run_id=1, label="build", started_at="t0")),
            False,
            False,
            True,
        ),
    ],
)
def test_waiting_round_trips_through_the_persisted_batch(
    waiting, suspend, awaiting_decision, has_background
) -> None:
    batch = ToolBatch(
        observations=[ToolObservation(tool_name="t", status="success", waiting=waiting)]
    )

    [restored] = ToolBatch.model_validate_json(batch.model_dump_json()).observations

    assert restored.waiting == waiting
    assert (restored.suspend, restored.awaiting_decision) == (suspend, awaiting_decision)
    assert (restored.background is not None) == has_background
