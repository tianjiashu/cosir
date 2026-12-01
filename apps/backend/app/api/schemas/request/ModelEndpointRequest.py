"""连接的访问方式（协议、地址、Key）：新建连接、连接测试与模型目录发现三个请求共用。"""

from pydantic import BaseModel, field_validator, model_validator

from app.api.schemas.request.model_connection_text import normalize_endpoint_text
from app.models.enums.model_protocol import ModelProtocol
from app.models.model_config_file import require_endpoint


class ModelEndpointRequest(BaseModel):
    """一个连接怎么访问：协议、地址与 Key；地址与 Key 一律必填（``require_endpoint``）。"""

    protocol: ModelProtocol
    base_url: str
    api_key: str

    @field_validator("base_url", "api_key")
    @classmethod
    def normalize_endpoint(cls, value: str, info) -> str:
        return normalize_endpoint_text(value, info.field_name)

    @model_validator(mode="after")
    def endpoint_complete(self) -> "ModelEndpointRequest":
        require_endpoint(self.base_url, self.api_key)
        return self
