"""文件修改工具的展示数据构造。

只产出客户端渲染所需的结构化事实数据（变更列表 + 完整 Git patch + 逐文件增删行数），不产出
摘要或展示条目；展示布局由客户端渲染规则层生成。展示数据不经过模型输出预算截断。

每条变更带两个口径，各有各的用处，客户端不自己合成：
- 这次操作（``patch`` / ``insertions`` / ``deletions``）：过程视角，调用行据此说这一步做了什么。
- 本回合净变化（``net``）：从这条路径在本回合里第一次被改之前算起，改动卡据此说最终改成了什么样。
  第一次改到某条路径时净差异逐字等于这次的 patch，只给计数、不重复下发 patch（见
  :func:`_build_net_change`）。

职责边界：
- 负责：``file-changes`` 这一个展示 ``kind`` 的全部投影（``write_file`` / ``edit_file`` 的
  ``modified`` / ``added``）。删除与移动走终端，没有文件变更卡片。
- 不负责：读取文件内容、回退业务事实或渲染规则；净变化的起点归
  :mod:`app.tools.display.file_change_baseline`。
"""

from typing import Any

from app.common.config.constant import Constant
from app.common.path.file_identity import RootDirectory
from app.core.tool.schemas import ToolExecutionContext
from app.tools.display.file_change_baseline import FileChangeStart, file_change_baseline
from app.tools.tool_handler.file.file_edit.file_diff import (
    FileDiffResult,
    count_diff_lines,
    format_git_diff,
)


def build_file_change_display_data(
    results: list[FileDiffResult], execution_context: ToolExecutionContext
) -> dict[str, Any]:
    """把文件修改快照转换为展示层事实元数据。

    参数:
        results: 文件修改前后的内容快照。
        execution_context: 取会话、回合（净变化按 ``turn`` 起算，回合号只在 Session 内唯一）与工作区根。

    返回:
        包含 ``changes`` 的展示元数据（逐文件计数，总数由客户端相加）。每个 change 使用完整的
        Git 风格 ``patch``，不因文本长度设置 ``truncated``。文件以 ``absolutePath`` 为身份（同一文件写成相对、
        绝对两种路径也是同一个），``workspacePath`` 在工作区外时为 null：改动卡据它只收工作区里的文件。

    异常:
        无。

    副作用:
        本回合首次改到的文件会登记进 ``file_change_baseline``。
    """

    workspace = RootDirectory.at(execution_context.workspace_root)
    changes = [
        _build_file_display_change(result, workspace, execution_context) for result in results
    ]
    return {
        "kind": "file-changes",
        "changes": changes,
    }


def _build_file_display_change(
    result: FileDiffResult, workspace: RootDirectory, execution_context: ToolExecutionContext
) -> dict[str, Any]:
    """构造单文件完整 Diff 展示数据，不携带完整文件快照。"""

    insertions, deletions = count_diff_lines(result)
    patch = format_git_diff(result)
    relative = workspace.relative(result.resolved)
    return {
        "workspacePath": relative.as_posix() if relative is not None else None,
        "absolutePath": str(result.resolved),
        "status": result.status,
        # 超出展示上限的 patch 不下发（null），卡片只留增删行数：大文件 diff 不进快照、推送与渲染。
        "patch": _within_budget(patch),
        "insertions": insertions,
        "deletions": deletions,
        "net": _build_net_change(
            result, execution_context.session_id, execution_context.turn, insertions, deletions
        ),
    }


def _build_net_change(
    result: FileDiffResult, session_id: int, turn: int, insertions: int, deletions: int
) -> dict[str, Any]:
    """这个文件从本回合起点到这次操作之后的累计差异。

    本回合第一次改到它时起点就是 ``result.before``，净差异与这次的 patch 逐字相同：只回计数，省掉
    一份重复的 patch 文本（客户端解释边界据「有没有 ``patch`` 键」还原，见前端
    ``readFileChanges``）。``patch`` 为 ``None`` 表示净差异超出展示上限、确实没有 diff 可看。
    """

    start = file_change_baseline.remember(
        session_id,
        turn,
        str(result.resolved),
        FileChangeStart(before=result.before, status=result.status),
    )
    if start is None:
        return {"insertions": insertions, "deletions": deletions}
    net = FileDiffResult(
        path=result.path,
        resolved=result.resolved,
        status=start.status,
        before=start.before,
        after=result.after,
    )
    net_insertions, net_deletions = count_diff_lines(net)
    return {
        "insertions": net_insertions,
        "deletions": net_deletions,
        "patch": _within_budget(format_git_diff(net)),
    }


def _within_budget(patch: str) -> str | None:
    """超出展示上限的 patch 不下发：大文件 diff 不进快照、推送与渲染。"""

    return patch if len(patch) <= Constant.Tools.DISPLAY_PATCH_MAX_CHARS else None
