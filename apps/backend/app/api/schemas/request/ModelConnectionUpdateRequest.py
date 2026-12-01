"""模型连接更新请求。"""

from pydantic import BaseModel, field_validator

from app.api.schemas.request.model_connection_text import (
    normalize_connection_text,
    normalize_endpoint_text,
)


class ModelConnectionUpdateRequest(BaseModel):
    """只覆盖显式传入的连接字段；不传 ``api_key`` 表示保留原 Key。协议不可改，所以不在这里。

    改完后是否填够由服务按 ``require_endpoint`` 裁决。
    """

    name: str | None = None
    base_url: str | None = None
    api_key: str | None = None

    @field_validator("name")
    @classmethod
    def normalize_name(cls, value: str | None, info) -> str | None:
        return None if value is None else normalize_connection_text(value, info.field_name)

    @field_validator("base_url", "api_key")
    @classmethod
    def normalize_endpoint(cls, value: str | None, info) -> str | None:
        return None if value is None else normalize_endpoint_text(value, info.field_name)
