"""文件编辑结果的 diff 投影：``write_file`` / ``edit_file`` 落盘前后的内容 → 改动卡的 Git 风格 diff 与增删行数。

设计边界：
- 只做 diff 投影，不读写文件、不关心工具权限。
- 复用标准库 ``difflib.unified_diff``，不重写差异算法。
"""

import difflib
from dataclasses import dataclass
from pathlib import Path

from app.tools.file_system.facts.file_mutation import FileMutation


@dataclass(frozen=True)
class FileDiffResult:
    """单个文件应用前后的内容快照与状态。

    参数:
        path: 模型写的路径原文（diff 头里的名字）。
        resolved: 解析后的绝对路径：这个文件的身份，改动卡归并、净变化起点与工作区内外都按它算。
        status: 变更状态，取值 ``modified`` / ``added``（删除与移动走终端，没有文件工具产出）。
        before: 应用前的内容（Add 传空字符串）。
        after: 应用后的内容。

    返回:
        无。

    异常:
        无。

    副作用:
        无（frozen dataclass，不可变）。
    """

    path: str
    resolved: Path
    status: str
    before: str
    after: str
    mutation: FileMutation | None = None


def _to_diff_lines(text: str) -> list[str]:
    """把模型看到的文本（``FileLines.text``）切成每行以 ``\\n`` 结尾的列表，供 ``difflib.unified_diff`` 逐行比较。

    只按 ``\\n`` 切、末尾换行不另起空行，与 ``FileLines`` 同一切法：``splitlines`` 还会在 ``\\f``、``\\u2028``
    等处断行，diff 的行号就和 ``read_file`` 对不上了。空文本返回空列表。
    """

    lines = text.split("\n")
    if lines[-1] == "":
        lines.pop()
    return [line + "\n" for line in lines]


def _unified_diff(old_text: str, new_text: str, path: str) -> str:
    """生成单文件的 unified diff 文本。

    参数:
        old_text: 应用前的内容（Add 传空字符串）。
        new_text: 应用后的内容。
        path: 文件相对路径，用于 diff 头 ``a/{path}`` / ``b/{path}``。

    返回:
        以换行连接的 unified diff；当 ``old_text == new_text``（无文本变化）时返回
        ``"(no textual change)"``，与 Hermes ``_unified_diff`` 占位一致，确保模型
        行为一致。

    异常:
        无。

    副作用:
        无。
    """

    if old_text == new_text:
        return "(no textual change)"
    return "".join(
        difflib.unified_diff(
            _to_diff_lines(old_text),
            _to_diff_lines(new_text),
            fromfile=f"a/{path}",
            tofile=f"b/{path}",
        )
    )


def format_git_diff(result: FileDiffResult) -> str:
    """生成可供客户端 diff 解析器消费的单文件 Git 风格 diff。

    参数:
        result: 文件变更前后的完整快照与状态。

    返回:
        以 ``diff --git`` 开头的 Git 风格 diff。文本未变化时返回空字符串。

    异常:
        无。

    副作用:
        无。

    说明:
        该结果只用于 UI 展示，不携带完整文件正文，也不承担回退或审计职责。
    """

    path = result.path
    git_header = f"diff --git a/{path} b/{path}"

    if result.before == result.after:
        return ""

    old_label = "/dev/null" if result.status == "added" else f"a/{path}"
    new_label = f"b/{path}"
    body = "".join(
        difflib.unified_diff(
            _to_diff_lines(result.before),
            _to_diff_lines(result.after),
            fromfile=old_label,
            tofile=new_label,
        )
    )
    return f"{git_header}\n{body}" if body else git_header


def _count_added(diff: str) -> int:
    """统计 unified diff 中新增行数（不含 ``+++`` 头与 ``@@`` 提示）。"""

    return sum(
        1 for line in diff.split("\n") if line.startswith("+") and not line.startswith("+++")
    )


def _count_removed(diff: str) -> int:
    """统计 unified diff 中删除行数（不含 ``---`` 头与 ``@@`` 提示）。"""

    return sum(
        1 for line in diff.split("\n") if line.startswith("-") and not line.startswith("---")
    )


def count_diff_lines(result: FileDiffResult) -> tuple[int, int]:
    """返回一个文件这次修改的 ``(新增行数, 删除行数)``，不含 diff 头与 ``@@`` 提示。

    展示数据只逐文件带计数，总数由客户端逐项相加：不另下发汇总，同一事实不出现第二个来源。
    """

    diff = _unified_diff(result.before, result.after, result.path)
    return _count_added(diff), _count_removed(diff)
