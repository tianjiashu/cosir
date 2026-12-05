import tempfile
from pathlib import Path

import pytest

from app.core.tool.schemas import ToolExecutionContext
from app.tools.display import file_change_display
from app.tools.display.file_change_baseline import FileChangeBaseline, FileChangeStart
from app.tools.display.file_change_display import (
    build_file_change_display_data,
)
from app.tools.tool_handler.file.file_edit.patch_diff import FileDiffResult, format_git_diff

SESSION = 7
# 真实存在的工作区根（判定工作区内外要 stat 它）；变更的文件本身不必存在。
WORKSPACE = Path(tempfile.mkdtemp()).resolve()


def _context(session_id: int, turn: int) -> ToolExecutionContext:
    return ToolExecutionContext(
        step_id="s",
        session_id=session_id,
        workspace_id=1,
        workspace_root=WORKSPACE,
        run_id=1,
        turn=turn,
    )


@pytest.fixture(autouse=True)
def _isolated_baseline(monkeypatch) -> None:
    """每个用例一份独立的起点登记表：生产用的是进程级单例，否则用例之间会互相留下起点。"""

    monkeypatch.setattr(file_change_display, "file_change_baseline", FileChangeBaseline())


def test_display_data_uses_git_patch_without_full_snapshots() -> None:
    result = FileDiffResult(
        path="src/app.py",
        resolved=WORKSPACE / "src/app.py",
        status="modified",
        before="old\n",
        after="new\n",
    )

    display = build_file_change_display_data([result], _context(SESSION, 1))

    change = display["changes"][0]
    assert change["patch"].startswith("diff --git a/src/app.py b/src/app.py\n")
    assert "--- a/src/app.py" in change["patch"]
    assert "+++ b/src/app.py" in change["patch"]
    assert "before" not in change
    assert "after" not in change


def test_git_patch_marks_added_files_from_dev_null() -> None:
    patch = format_git_diff(
        FileDiffResult(
            path="new.py", resolved=WORKSPACE / "new.py", status="added", before="", after="value\n"
        )
    )

    assert "--- /dev/null" in patch
    assert "+++ b/new.py" in patch


def test_display_data_keeps_the_complete_oversized_patch() -> None:
    result = FileDiffResult(
        path="large.py",
        resolved=WORKSPACE / "large.py",
        status="modified",
        before="old\n" * 600,
        after="new\n" * 600,
    )

    change = build_file_change_display_data([result], _context(SESSION, 1))["changes"][0]

    assert change["patch"] == format_git_diff(result)
    assert "truncated" not in change


# 目的：超大文件的 diff 不进快照与推送，卡片仍能说出改了多少；潜在缺陷：整段下发撑爆快照，或连计数一起丢掉。
def test_patch_over_the_display_budget_is_omitted_but_counts_remain(monkeypatch) -> None:
    from app.common.config.constant import Constant

    monkeypatch.setattr(Constant.Tools, "DISPLAY_PATCH_MAX_CHARS", 200)
    small = FileDiffResult(
        path="a.py", resolved=WORKSPACE / "a.py", status="modified", before="old\n", after="new\n"
    )
    large = FileDiffResult(
        path="b.py",
        resolved=WORKSPACE / "b.py",
        status="modified",
        before="old\n" * 80,
        after="new\n" * 80,
    )

    changes = build_file_change_display_data([small, large], _context(SESSION, 1))["changes"]

    assert changes[0]["patch"] == format_git_diff(small)
    assert changes[1]["patch"] is None
    assert (changes[1]["insertions"], changes[1]["deletions"]) == (80, 80)


# 目的：第一次改到某条路径时净差异就是这次的 diff，不重复下发同一份 patch；
# 潜在缺陷：无条件下发 net.patch，让每条变更的载荷翻倍。
def test_first_change_of_a_path_reports_counts_without_repeating_the_patch() -> None:
    result = FileDiffResult(
        path="a.py", resolved=WORKSPACE / "a.py", status="added", before="", after="one\ntwo\n"
    )

    change = build_file_change_display_data([result], _context(SESSION, 1))["changes"][0]

    assert change["net"] == {"insertions": 2, "deletions": 0}
    assert "patch" not in change["net"]


# 目的：同一回合里改了又改时，净变化从这条路径第一次被改之前算起，而不是两次操作相加；
# 潜在缺陷：按最后一次操作或逐次累计报数，让卡片上的数字和文件最终状态对不上。
def test_later_changes_report_the_net_diff_from_the_turn_start() -> None:
    first = FileDiffResult(
        path="a.py",
        resolved=WORKSPACE / "a.py",
        status="modified",
        before="one\n",
        after="one\ntwo\n",
    )
    second = FileDiffResult(
        path="a.py",
        resolved=WORKSPACE / "a.py",
        status="modified",
        before="one\ntwo\n",
        after="one\ntwo\nthree\n",
    )

    build_file_change_display_data([first], _context(SESSION, 1))
    net = build_file_change_display_data([second], _context(SESSION, 1))["changes"][0]["net"]

    assert (net["insertions"], net["deletions"]) == (2, 0)
    assert "+two" in net["patch"] and "+three" in net["patch"]


# 目的：首次是新建时，净差异同样从 /dev/null 算起；潜在缺陷：第二次是 modified 就把净 diff 写成改文件。
def test_net_diff_of_a_file_created_this_turn_starts_from_dev_null() -> None:
    build_file_change_display_data(
        [
            FileDiffResult(
                path="new.py",
                resolved=WORKSPACE / "new.py",
                status="added",
                before="",
                after="one\n",
            )
        ],
        _context(SESSION, 1),
    )
    net = build_file_change_display_data(
        [
            FileDiffResult(
                path="new.py",
                resolved=WORKSPACE / "new.py",
                status="modified",
                before="one\n",
                after="one\ntwo\n",
            )
        ],
        _context(SESSION, 1),
    )["changes"][0]["net"]

    assert "--- /dev/null" in net["patch"]
    assert (net["insertions"], net["deletions"]) == (2, 0)


# 目的：改动卡按回合画，换一个回合就重新起算——一个 Run 里用户插话就会开新回合，拿 Run 分桶会让后一个
# 回合的卡片把前一个回合的改动算进自己的数字和 diff。潜在缺陷：按 Run 或按 Session 分桶，跨回合串。
def test_a_new_turn_in_the_same_run_starts_the_net_change_over() -> None:
    first = FileDiffResult(
        path="a.py", resolved=WORKSPACE / "a.py", status="modified", before="one\n", after="two\n"
    )
    second = FileDiffResult(
        path="a.py", resolved=WORKSPACE / "a.py", status="modified", before="two\n", after="three\n"
    )

    build_file_change_display_data([first], _context(SESSION, 1))
    net = build_file_change_display_data([second], _context(SESSION, 2))["changes"][0]["net"]

    assert net == {"insertions": 1, "deletions": 1}


# 目的：回合号只在 Session 内唯一（fork 会原样复制），不同 Session 的同一回合号互不影响；
# 潜在缺陷：键漏掉 session_id，分叉出来的会话和来源会话互相串起点。
def test_the_same_turn_number_in_another_session_is_a_separate_baseline() -> None:
    first = FileDiffResult(
        path="a.py", resolved=WORKSPACE / "a.py", status="modified", before="one\n", after="two\n"
    )
    second = FileDiffResult(
        path="a.py", resolved=WORKSPACE / "a.py", status="modified", before="two\n", after="three\n"
    )

    build_file_change_display_data([first], _context(SESSION, 1))
    net = build_file_change_display_data([second], _context(SESSION + 1, 1))["changes"][0]["net"]

    assert net == {"insertions": 1, "deletions": 1}


# 目的：起点被淘汰后退回「本次即净变化」，不报错也不报出错误的净值；
# 潜在缺陷：为了留住起点无上限地占内存，或淘汰后拿旧起点算出错的 diff。
def test_evicted_start_falls_back_to_the_change_itself(monkeypatch) -> None:
    baseline = FileChangeBaseline()
    monkeypatch.setattr(baseline, "_MAX_CHARS", 1)
    start = FileChangeStart(before="a" * 8, status="modified")

    assert baseline.remember(SESSION, 1, "a.py", start) is None
    assert baseline.remember(SESSION, 1, "b.py", start) is None
    # 上限只留得下最近一条：更早的 a.py 已被淘汰，再改它就按本次算。
    assert baseline.remember(SESSION, 1, "a.py", start) is None
    assert baseline.remember(SESSION, 1, "b.py", start) is None


# 目的：文件以解析后的绝对路径为身份，工作区外的标出来；潜在缺陷：同一文件写成相对、绝对两种路径就成了两个起点、
# 改动卡两行，或临时目录里的写入混进改动卡。
def test_a_file_is_identified_by_its_resolved_path_and_marked_outside_the_workspace() -> None:
    first = FileDiffResult(
        path="a.py", resolved=WORKSPACE / "a.py", status="modified", before="one\n", after="two\n"
    )
    second = FileDiffResult(
        path=str(WORKSPACE / "a.py"),
        resolved=WORKSPACE / "a.py",
        status="modified",
        before="two\n",
        after="three\n",
    )
    outside = FileDiffResult(
        path="../x.py", resolved=WORKSPACE.parent / "x.py", status="added", before="", after="x\n"
    )

    change = build_file_change_display_data([first], _context(SESSION, 1))["changes"][0]
    again, away = build_file_change_display_data([second, outside], _context(SESSION, 1))["changes"]

    assert (change["workspacePath"], change["absolutePath"]) == ("a.py", str(WORKSPACE / "a.py"))
    assert again["absolutePath"] == change["absolutePath"]
    assert (again["net"]["insertions"], again["net"]["deletions"]) == (1, 1) and "+three" in again[
        "net"
    ]["patch"]
    assert away["workspacePath"] is None and away["absolutePath"] == str(WORKSPACE.parent / "x.py")
