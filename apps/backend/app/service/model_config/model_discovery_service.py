"""模型目录发现用例：向连接所用的协议实现要模型列表，把失败归成可展示的原因。"""

from __future__ import annotations

import asyncio
from dataclasses import dataclass

from app.common.config.logging.logger import log
from app.core.llm_provider.base.discovered_model import DiscoveredModel
from app.core.llm_provider.model_factory import CHAT_MODELS, classify_model_failure
from app.core.llm_provider.model_failure import extract_model_response_message
from app.models.enums.error_kind import ErrorKind
from app.models.enums.model_protocol import ModelProtocol
from app.service.model_config.probe_failure_messages import probe_failure_message


@dataclass(frozen=True)
class ModelDiscoveryResult:
    """发现的结果：成功时是模型列表（可能为空），失败时带错误种类、受控文案与厂商原话。"""

    models: tuple[DiscoveredModel, ...] = ()
    error_code: str | None = None
    error_message: str | None = None
    vendor_message: str | None = None


class ModelDiscoveryService:
    """只编排：请求怎么发、响应怎么读归协议实现（``ChatModel.discover``）。

    发现是配置表单的辅助能力，失败不抛给调用方，而是把原因带回去——「鉴权失败」和「接口没有返回
    模型」对用户是两件事，不能都显示成空列表。不负责持久化与连接测试。
    """

    async def discover(
        self, *, protocol: ModelProtocol, base_url: str, api_key: str
    ) -> ModelDiscoveryResult:
        """返回远端可见的模型；不抛远端请求异常，仅保留 ``asyncio.CancelledError`` 语义。

        副作用:
            发起一次带系统代理的外部 HTTP 请求，并写入不含 API Key 的结构化日志。
        """

        try:
            models = await CHAT_MODELS[protocol].discover(base_url=base_url, api_key=api_key)
        except asyncio.CancelledError:
            raise
        except Exception as exc:  # noqa: BLE001 —— 边界：归类为发现失败并记 warning
            kind = classify_model_failure(exc) or ErrorKind.MODEL_UNKNOWN
            vendor_message = extract_model_response_message(exc)
            log.warning(
                "model_discovery_failed",
                extra={
                    "msg": "模型目录发现失败",
                    "data": {
                        "protocol": protocol,
                        "base_url": base_url,
                        "failure_kind": kind.value,
                        "error_type": type(exc).__name__,
                        "vendor_message": vendor_message,
                    },
                },
            )
            return ModelDiscoveryResult(
                error_code=kind.value,
                error_message=probe_failure_message(kind),
                vendor_message=vendor_message,
            )
        log.info(
            "model_discovery_succeeded",
            extra={
                "msg": "模型目录发现成功",
                "data": {"protocol": protocol, "base_url": base_url, "model_count": len(models)},
            },
        )
        return ModelDiscoveryResult(models=tuple(models))
