"""连接测试与模型发现失败的受控文案目录。

把模型错误种类（``ErrorKind``，与 Run 失败同一套）映射为配置页上的受控短文案：这里的措辞面向
「正在填连接」的用户（检查地址、Key、模型名），与 Run 失败的文案（``core/workflow/run_failure``）
不是同一份。没有登记的种类回退到通用文案，不把原始异常透给用户；厂商的原话由调用方另行附带。
"""

from __future__ import annotations

from app.models.enums.error_kind import ErrorKind

__all__ = ["probe_failure_message"]

_FALLBACK_MESSAGE = "连接失败，请检查 API 地址、API Key 和模型名称"

_PROBE_FAILURE_MESSAGES: dict[ErrorKind, str] = {
    ErrorKind.MODEL_AUTH_FAILED: "鉴权失败，请检查 API Key 是否正确且有权访问该模型",
    ErrorKind.MODEL_NOT_FOUND: "地址或模型不存在，请检查 API 地址与模型名称",
    ErrorKind.MODEL_INVALID_REQUEST: "请求被拒绝，请检查模型名称与参数是否被该接口支持",
    ErrorKind.MODEL_CONTEXT_WINDOW_EXCEEDED: "请求被拒绝，请检查模型名称与参数是否被该接口支持",
    ErrorKind.MODEL_RATE_LIMITED: "触发限流，请稍后重试",
    ErrorKind.MODEL_INSUFFICIENT_QUOTA: "额度或余额不足，请检查账户",
    ErrorKind.MODEL_TIMEOUT: "连接超时，请检查网络、代理或接口可用性",
    ErrorKind.MODEL_NETWORK_ERROR: "网络连接失败，请检查网络、代理或 API 地址",
    ErrorKind.MODEL_INVALID_RESPONSE: "接口没有返回可用的模型响应，请检查 API 地址是否正确",
    ErrorKind.MODEL_SERVICE_ERROR: "上游服务异常，请稍后重试",
    ErrorKind.MODEL_CONTENT_BLOCKED: "请求被模型服务拦截",
}


def probe_failure_message(kind: ErrorKind | None) -> str:
    """返回错误种类对应的受控文案；``None`` 与未登记的种类回退到通用文案。"""

    if kind is None:
        return _FALLBACK_MESSAGE
    return _PROBE_FAILURE_MESSAGES.get(kind, _FALLBACK_MESSAGE)
