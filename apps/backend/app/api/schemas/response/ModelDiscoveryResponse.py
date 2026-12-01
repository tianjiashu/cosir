"""模型目录发现响应。"""

from pydantic import BaseModel

from app.models.enums.reasoning_effort import ReasoningEffort
from app.service.model_config.model_discovery_service import ModelDiscoveryResult


class DiscoveredModelResponse(BaseModel):
    """目录里的一个模型；接口给不出的能力为 ``null``，由用户在表单里声明。"""

    model_name: str
    display_name: str | None
    context_window_k: int | None
    supports_image: bool | None
    effort_levels: tuple[ReasoningEffort, ...] | None


class ModelDiscoveryResponse(BaseModel):
    """可选模型列表，或发现失败的原因。

    失败时 ``models`` 为空、``error_message`` 是受控文案，``vendor_message`` 是厂商的原话（可能为空）；
    不透传厂商的完整响应。成功但目录为空时三个错误字段都是 ``null``。
    """

    models: list[DiscoveredModelResponse]
    error_code: str | None
    error_message: str | None
    vendor_message: str | None

    @classmethod
    def from_result(cls, result: ModelDiscoveryResult) -> "ModelDiscoveryResponse":
        return cls(
            models=[
                DiscoveredModelResponse(
                    model_name=model.model_name,
                    display_name=model.display_name,
                    context_window_k=model.context_window_k,
                    supports_image=model.supports_image,
                    effort_levels=model.effort_levels,
                )
                for model in result.models
            ],
            error_code=result.error_code,
            error_message=result.error_message,
            vendor_message=result.vendor_message,
        )
