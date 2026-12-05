"""Conversation Run 失败的稳定 code 与面向用户的受控文案目录。

单一职责：Run 失败 code 的契约——工作流抛出的已知失败（``WorkflowRunFailure``）、「code → 受控用户文案」
这一张表，以及把错误终态映射为受控错误契约。

模型调用错误的分类词表是 ``ErrorKind``（``app/models/enums/error_kind.py``）：本模块**不再
另行定义** ``model_*`` 系列 code，只用 ``ErrorKind`` 成员的稳定字符串值作为文案键，避免同一
语义出现两套并行事实源。

不负责：把异常归类为 code（见 ``app.core.llm_provider.model_factory.classify_model_failure``）、持久化
（见 ``RunLedger``）、Transport 投影与渲染（见 ``app.assistant_transport.state``
与前端 renderer）。

设计约束：
- 文案必须与 provider 解耦：主语统一用「模型服务」这类通用表述，不出现厂商名、模型名、
  HTTP 状态码或原始报文片段。provider 原始异常只允许进入日志与模型通道。
- 同一 code 同时充当 ``runs.end_reason`` 与 ``RunError.code``，
  故本模块只维护一份标识，避免两处漂移。
- 未知 code 一律回退到通用文案，保证 UI 永远拿得到可展示文本。
"""

from __future__ import annotations

from app.common.config.constant import Constant
from app.models.enums.error_kind import ErrorKind
from app.models.run.run_record import RunError
from app.models.run.run_status import ERROR_RUN_STATUSES, RunStatus

# 唯一文案目录：键为失败 code，值为面向用户的受控文案。
_RUN_FAILURE_MESSAGES: dict[str, str] = {
    Constant.Run.RUN_FAILURE_CODE_UNKNOWN: Constant.Run.DEFAULT_MESSAGE,
    Constant.Run.RUN_FAILURE_CODE_CANCELLED: "已停止这次运行",
    Constant.Run.RUN_FAILURE_CODE_MODEL_CONFIG_UNAVAILABLE: "模型配置不可用，请检查模型设置后重试",
    Constant.Run.RUN_FAILURE_CODE_MODEL_OUTPUT_INVALID: "模型未返回可用内容，请重试",
    Constant.Run.RUN_FAILURE_CODE_MAX_STEPS: "已达最大步数上限，已停止这次运行",
    Constant.Run.RUN_FAILURE_CODE_CONTEXT_PROTOCOL_INVALID: (
        "工具调用上下文不完整，已停止执行并保留原始记录，请查看日志排查"
    ),
    Constant.Run.RUN_FAILURE_CODE_GRAPH_FAILED: "对话运行中断，请重试",
    Constant.Run.RUN_FAILURE_CODE_GRAPH_ALREADY_FINISHED: "这次运行已结束，无法继续，请新建会话",
    Constant.Run.RUN_FAILURE_CODE_BACKEND_RESTARTED: "后端已重启，这次运行被中断，请重新发送",
    # 取消类：领域侧只给到这些原因时的通用文案。
    Constant.Run.RUN_END_REASON_USER_CANCELLED: "已停止这次运行",
    Constant.Run.RUN_END_REASON_PARENT_CANCELLED: "上游会话已停止，这次运行随之取消",
    Constant.Run.RUN_END_REASON_YIELDED: "等待批准时用户在显示它的会话里发了新消息，这次运行已让位停下",
    # 模型调用错误：code 来自 ErrorKind（唯一分类词表），此处只登记文案。
    ErrorKind.MODEL_AUTH_FAILED.value: "模型服务鉴权失败，请检查 API Key 配置",
    ErrorKind.MODEL_INSUFFICIENT_QUOTA.value: "模型服务配额或余额不足，请充值或更换模型",
    ErrorKind.MODEL_RATE_LIMITED.value: "模型服务请求过于频繁，请稍后重试",
    ErrorKind.MODEL_TIMEOUT.value: "模型服务响应超时，请稍后重试",
    ErrorKind.MODEL_NETWORK_ERROR.value: "无法连接模型服务，请检查网络或代理设置",
    ErrorKind.MODEL_SERVICE_ERROR.value: "模型服务暂时不可用，请稍后重试",
    ErrorKind.MODEL_NOT_FOUND.value: "所选模型当前不可用，请在模型设置中重新选择",
    ErrorKind.MODEL_CONTEXT_WINDOW_EXCEEDED.value: "上下文过长，请新建会话或精简内容后重试",
    ErrorKind.MODEL_INVALID_REQUEST.value: "请求被模型服务拒绝，请检查模型设置或精简输入后重试",
    ErrorKind.MODEL_CONTENT_BLOCKED.value: "模型拒绝了这次请求，请调整输入后重试",
    ErrorKind.MODEL_INVALID_RESPONSE.value: "模型服务返回了无法识别的响应，请检查接口地址后重试",
    ErrorKind.MODEL_UNKNOWN.value: "模型服务返回未知错误，请重试",
}


def run_failure_message(code: str | None) -> str:
    """把 Run 失败 code 映射为面向用户的受控文案。

    参数:
        code: 失败 code（通常来自 ``runs.end_reason``，取值是流程 code 常量或
            ``ErrorKind`` 的 ``model_*`` 值）；为 ``None`` 或未登记时使用通用兜底文案。

    返回:
        非空的中文受控文案；保证不含 provider 名称、模型名、原始报文或状态码。

    异常:
        无。

    副作用:
        无（纯函数）。
    """

    if code is None:
        return Constant.Run.DEFAULT_MESSAGE
    return _RUN_FAILURE_MESSAGES.get(code, Constant.Run.DEFAULT_MESSAGE)


def run_terminal_error(
    status: RunStatus,
    end_reason: str | None,
    message: str | None = None,
) -> RunError | None:
    """把迁移目标状态映射为持久化错误契约；只有 ``failed`` / ``cancelled`` 写错误。

    参数:
        end_reason: 领域侧终态原因；仅当它是合法标识符（``isidentifier()``）时才作为 ``code``
            落库，避免把自由文本写进受控字段。
        message: 模型失败时厂商的原话（HTTP 响应体的 ``message``、拒绝作答的说明）；有就附在受控文案
            之后，为空或全空白时只有受控文案。

    返回:
        错误终态返回受控的 ``RunError``，其余状态返回 ``None``。未登记的 code
        回退通用失败文案，保证 UI 始终拿得到可展示文本。
    """

    if status not in ERROR_RUN_STATUSES:
        return None
    code = end_reason if isinstance(end_reason, str) and end_reason.isidentifier() else None
    if code is None:
        code = (
            Constant.Run.RUN_FAILURE_CODE_CANCELLED
            if status is RunStatus.CANCELLED
            else Constant.Run.RUN_FAILURE_CODE_UNKNOWN
        )
    controlled = run_failure_message(code)
    vendor = message.strip() if isinstance(message, str) else ""
    # 受控文案告诉用户出了哪类问题、下一步做什么；厂商原话补上具体原因（常是英文），两者一起给。
    return RunError(code=code, message=f"{controlled}（{vendor}）" if vendor else controlled)


__all__ = [
    "run_failure_message",
    "run_terminal_error",
]


class WorkflowRunFailure(Exception):
    """工作流已知业务失败，携带稳定错误码交由 Runtime 落定失败状态。

    ``vendor_message`` 是厂商对这次失败的说明（如拒绝作答的理由），有就作为 Run 错误的展示文案，
    没有时用 code 对应的受控文案。
    """

    def __init__(
        self, failure_code: str, message: str, *, vendor_message: str | None = None
    ) -> None:
        super().__init__(message)
        self.failure_code = failure_code
        self.vendor_message = vendor_message
