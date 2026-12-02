"""全局指令（``AGENTS.md``）配置的 HTTP 路由。

负责 ``/configuration/global-instructions`` 的读取与保存：schema 转换、依赖装配与错误映射。
token 预算检查、路径边界与原子写入由 ``InstructionConfigurationService`` 承担，本模块不直接
读写文件。
"""

from __future__ import annotations

from app.api.configuration.errors import ConfigurationErrorMapping
from app.api.schemas.request.ConfigurationDocumentUpdateRequest import (
    ConfigurationDocumentUpdateRequest,
)
from app.api.schemas.response.GlobalInstructionResponse import GlobalInstructionResponse
from app.app import app
from app.service.configuration.instructions.global_instruction_service import (
    InstructionConfigurationService,
)


@app.get("/configuration/global-instructions", response_model=GlobalInstructionResponse)
def get_global_instruction_configuration() -> GlobalInstructionResponse:
    with ConfigurationErrorMapping():
        return GlobalInstructionResponse.from_document(InstructionConfigurationService().read())


@app.put("/configuration/global-instructions", response_model=GlobalInstructionResponse)
def update_global_instruction_configuration(
    payload: ConfigurationDocumentUpdateRequest,
) -> GlobalInstructionResponse:
    with ConfigurationErrorMapping():
        document = InstructionConfigurationService().update(payload.content, base_revision=payload.base_revision)
        return GlobalInstructionResponse.from_document(document)
