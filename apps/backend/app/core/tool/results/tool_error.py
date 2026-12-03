"""失败工具观察的纯工厂与共享文本助手。

本模块承载失败观察的**唯一收口** :func:`tool_error`，以及文件类工具复用的
:func:`os_error_message`。``ToolAccessGate``（未知工具/权限拒绝/参数非法）、
``ToolExecutor``（handler 异常）以及各 handler（路径越界/无匹配等）的
失败分支全部经此构造。交给模型的失败文本（错误事实 + 下一步建议）由调用点直接写成一段
``content``：只有调用点知道该失败能否靠改参数修好，重试与否用自然语言写进建议里，
工厂不再拼装固定的 ``error:`` / ``hint:`` / ``reason:`` 模板。

取消类观察的文案与工厂收口在 :mod:`app.core.tool.results.tool_cancelled`，不在本模块——
取消是「主动中止」而非「执行故障」，其 reason 语义（是否重试由用户指令决定）与失败
观察不同，单独归口以避免与确定性失败的重试提示混淆。
"""

import errno

from app.core.tool.schemas import ToolObservation
from app.core.tool.schemas.tool_names import (
    TOOL_APPLY_PATCH,
    TOOL_DELEGATE_TASK,
    TOOL_EDIT_FILE,
    TOOL_EXECUTE_TERMINAL,
    TOOL_FIND_FILES,
    TOOL_READ_FILE,
    TOOL_SEARCH_CONTENT,
    TOOL_START_SESSION,
    TOOL_WEB_FETCH,
    TOOL_WEB_SEARCH,
    TOOL_WRITE_FILE,
)
from app.models.message_context.message_metadata.tool_message_metadata import ToolResultFacts

_DEFAULT_STATUS_HINTS = {
    TOOL_READ_FILE: "读取失败",
    TOOL_WRITE_FILE: "写入失败",
    TOOL_EDIT_FILE: "编辑失败",
    TOOL_APPLY_PATCH: "补丁失败",
    TOOL_SEARCH_CONTENT: "搜索失败",
    TOOL_FIND_FILES: "搜索失败",
    TOOL_EXECUTE_TERMINAL: "命令失败",
    TOOL_WEB_SEARCH: "搜索失败",
    TOOL_WEB_FETCH: "抓取失败",
    TOOL_DELEGATE_TASK: "委派失败",
    TOOL_START_SESSION: "未能开出",
}
STATUS_HINT_MAX_LENGTH = 8


def normalize_status_hint(tool_name: str, status_hint: object) -> str:
    """Return the bounded UI hint used by failed tool observations.

    The persisted transport result is untrusted reconstruction input, so its hint
    follows the same fallback rule as :func:`tool_error`: only a non-empty,
    trimmed string within the UI length budget is retained.  Otherwise the
    tool's controlled default (or the generic failure hint) is returned.
    """

    hint = status_hint.strip() if isinstance(status_hint, str) else ""
    if not hint or len(hint) > STATUS_HINT_MAX_LENGTH or not hint.isprintable():
        return _DEFAULT_STATUS_HINTS.get(tool_name, "执行失败")
    return hint


# 按 errno 给下一步：系统原因只说发生了什么，模型还要知道能做什么。没登记的只报原因——多半是
# 磁盘、设备一类模型修不了的问题，硬给建议反而误导。
_OS_ERROR_ADVICE = {
    errno.ENOENT: "Check the path.",
    errno.ENOTDIR: "Check the path.",
    errno.EISDIR: "Give a file path, not a directory.",
    errno.EACCES: "Ask the user if you need access.",
    errno.EPERM: "Ask the user if you need access.",
    errno.ENOSPC: "Tell the user the disk is full.",
    errno.EROFS: "The file system is read-only; write somewhere else.",
}


def os_error_message(exc: OSError, action: str) -> str:
    """把 ``OSError`` 转成给模型的一句话（文件类工具共用）：动作、路径、人读原因，加上按 errno 的下一步。

    参数:
        exc: 捕获到的操作系统异常；有 ``filename`` 时写进句子，模型不必回头对是哪个文件。
        action: 正在进行的动作（如 ``"read the file"``），构成「could not …」的主语。

    返回:
        以句号结尾的完整文本，调用方原样交给模型、不再另加建议；原因优先取 ``strerror`` 并转成小写，
        缺失时退化为异常原文或 errno 名。
    """

    detail = (exc.strerror or str(exc)).strip().rstrip(". ")
    if not detail:
        code = exc.errno
        fallback = errno.errorcode.get(code) if code is not None else None
        detail = fallback or "unknown OS error"
    detail = detail[:1].lower() + detail[1:]
    where = f" {exc.filename}" if exc.filename else ""
    advice = _OS_ERROR_ADVICE.get(exc.errno) if exc.errno is not None else None
    return f"could not {action}{where}: {detail}." + (f" {advice}" if advice else "")


def tool_error(
    tool_name: str,
    content: str,
    tool_call_id: str = "",
    status_hint: str | None = None,
    partial_display: dict | None = None,
    *,
    facts: ToolResultFacts | None = None,
) -> ToolObservation:
    """构造失败的工具观察结果（纯工厂函数）。

    参数:
        tool_name: 触发失败的工具名称。
        content: 原样交给模型的英文失败文本：先点明失败动作与直接人读原因（如
            ``could not write the file: permission denied``），再给下一步建议；**不得**塞原始
            异常噪声或堆栈摘要。
        tool_call_id: 关联的模型工具调用 id，默认空字符串。
        status_hint: 客户端短提示，建议约 5 个字，最长 8 个字符；不会回传给模型。省略时按
            ``tool_name`` 选择工具默认提示。错误观察的 ``display_data`` 固定只包含该提示，
            不承载目标、结果或完整错误原因。
        partial_display: 失败前已经实际发生的结构化部分结果（成功态展示投影，带 ``kind``），如补丁写了一部分
            文件后失败时的 ``file-changes``：用户要看到「它其实改了什么」，调用行与汇总的增删数也算上它。
            只放执行器真实收集到的事实，不得伪造成功数据。
    """
    observation = ToolObservation(
        tool_name=tool_name,
        status="error",
        content=content,
        tool_call_id=tool_call_id,
        facts=facts,
    )
    # 错误 UI 通道只有短提示与真实发生的部分结果；完整失败文本仅供模型通道。
    observation.display_data = {
        **(partial_display or {}),
        "status_hint": normalize_status_hint(tool_name, status_hint),
    }
    return observation
