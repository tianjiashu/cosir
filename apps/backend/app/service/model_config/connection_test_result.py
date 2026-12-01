"""模型连接测试结果值对象。"""

from dataclasses import dataclass


@dataclass(frozen=True)
class ModelConfigTestResult:
    """一次真实模型请求的结果。

    ``error_message`` 是受控文案；``vendor_message`` 是厂商响应体里的原话（可能为空），只在配置页
    作为补充显示，帮用户看到「此模型要求……」这类受控文案覆盖不到的原因。
    """

    success: bool
    elapsed_ms: int | None
    error_code: str | None = None
    error_message: str | None = None
    vendor_message: str | None = None
