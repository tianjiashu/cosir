"""Run 的结束原因怎么告诉模型：英文短语一张表，读自己的上一个 Run、读派生会话的汇报与进度都用它。

为什么不复用 ``run_failure``：那是给用户看的中文受控文案，带「请检查 API Key」这类操作指引，交给模型会
让它以为该自己去改配置；模型要知道的是「为什么停、重试有没有用」。两张表的键相同（``runs.end_reason``），
受众不同，各自维护。

短语是不带主语的分词短语（「stopped by the user」），由调用方接在 ``ended`` / ``its last run`` 之后。
"""

from __future__ import annotations

from app.common.config.constant import Constant
from app.models.enums.error_kind import ErrorKind

_CONFIG = "failed: the model settings were rejected; retrying will not help until the user fixes them"
_TRANSIENT = "failed: the model service was temporarily unavailable; a retry may work"
_REJECTED = "failed: the model service rejected the request"
_INTERNAL = "failed: an internal error stopped it"

_PHRASES: dict[str, str] = {
    Constant.Run.RUN_END_REASON_USER_CANCELLED: "stopped by the user",
    # 只有读别的会话的进度时会说到它（自己的上游停止由上游交代）：读者就是派生方，或派生方的派生方。
    Constant.Run.RUN_END_REASON_PARENT_CANCELLED: "stopped from upstream (you or your deriver)",
    Constant.Run.RUN_END_REASON_YIELDED: (
        "paused because the user sent a new message while a terminal approval was pending"
    ),
    Constant.Run.RUN_END_REASON_RUNTIME_RESTARTED: "interrupted by a backend restart",
    Constant.Run.RUN_FAILURE_CODE_MAX_STEPS: "stopped at the step limit",
    Constant.Run.RUN_FAILURE_CODE_MODEL_OUTPUT_INVALID: "failed: the model returned no usable output",
    Constant.Run.RUN_FAILURE_CODE_MODEL_CONFIG_UNAVAILABLE: _CONFIG,
    ErrorKind.MODEL_NOT_CONFIGURED.value: _CONFIG,
    ErrorKind.MODEL_AUTH_FAILED.value: _CONFIG,
    ErrorKind.MODEL_INSUFFICIENT_QUOTA.value: _CONFIG,
    ErrorKind.MODEL_NOT_FOUND.value: _CONFIG,
    ErrorKind.MODEL_RATE_LIMITED.value: _TRANSIENT,
    ErrorKind.MODEL_TIMEOUT.value: _TRANSIENT,
    ErrorKind.MODEL_NETWORK_ERROR.value: _TRANSIENT,
    ErrorKind.MODEL_SERVICE_ERROR.value: _TRANSIENT,
    ErrorKind.MODEL_UNKNOWN.value: _TRANSIENT,
    ErrorKind.MODEL_CONTEXT_WINDOW_EXCEEDED.value: (
        "failed: the conversation exceeded the model's context window"
    ),
    ErrorKind.MODEL_INVALID_REQUEST.value: _REJECTED,
    ErrorKind.MODEL_CONTENT_BLOCKED.value: _REJECTED,
    ErrorKind.MODEL_INVALID_RESPONSE.value: _REJECTED,
    Constant.Run.RUN_FAILURE_CODE_CONTEXT_PROTOCOL_INVALID: _INTERNAL,
    Constant.Run.RUN_FAILURE_CODE_GRAPH_FAILED: _INTERNAL,
}


def describe_run_end(end_reason: str | None) -> str:
    """结束原因的英文短语；没登记的原因（含 ``None``）一律按内部错误说，不把原始 code 交给模型。"""
    return _PHRASES.get(end_reason or "", _INTERNAL)
