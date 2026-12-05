"""模型供应层的入口：按已解析的模型构造聊天模型、启动后预热各协议的 SDK、把模型调用异常归到错误种类，
并把回放状态的协议细节（观测用的推理文本、调用改名）按来源协议交给对应实现。"""

import asyncio
import time
from collections.abc import Mapping
from typing import Any, cast

import httpx
import httpx2
from openai.types.chat import (
    ChatCompletionAssistantMessageParam,
    ChatCompletionMessageFunctionToolCallParam,
)

from app.common.config.logging.logger import log
from app.core.agents.resolved_model import ResolvedModel
from app.core.llm_provider.anthropic.anthropic_model import AnthropicChatModel
from app.core.llm_provider.base.chat_model import ChatModel
from app.core.llm_provider.base.invalid_model_response import InvalidModelResponse
from app.core.llm_provider.canonical_message import replace_replay_payload, replay_state
from app.core.llm_provider.model_failure import exception_chain
from app.core.llm_provider.openai.openai_model import OpenAIChatModel
from app.models.enums.error_kind import ErrorKind
from app.models.enums.model_protocol import ModelProtocol

__all__ = [
    "CHAT_MODELS",
    "build_chat_model",
    "classify_model_failure",
    "reasoning_text",
    "rename_tool_call",
    "warm_up_chat_models",
]

# 接口协议 → 实现；加一种协议就在这里登记一项。
CHAT_MODELS: dict[ModelProtocol, type[ChatModel]] = {
    "openai": OpenAIChatModel,
    "anthropic": AnthropicChatModel,
}


def build_chat_model(settings: ResolvedModel) -> ChatModel:
    """按连接的协议构造一次驱动独占的聊天模型；只做本地构造（HTTP client），不发请求、不读配置服务。"""
    log.info(
        "llm_model_selected",
        extra={
            "msg": "构建聊天模型",
            "data": {
                "protocol": settings.protocol,
                "model": settings.model_name,
                "base_url": settings.base_url,
            },
        },
    )
    return CHAT_MODELS[settings.protocol].build(settings)


def warm_up_chat_models() -> None:
    """逐个协议离线预热 SDK（见 ``ChatModel.warm_up``）；阻塞调用，只能在工作线程里跑，各用一个私有事件循环。

    后端 ready 之后由 lifespan 放进后台线程：不推迟 ready，也不占事件循环（纯 Python 的导入与构建每隔
    几毫秒就把 GIL 让回去）。预热还没做完时来了 Run，那次调用等同一模块的导入锁，与不预热时一样。
    预热失败（罐装应答与升级后的 SDK 对不上）不影响任何功能，只是首次调用仍会停顿，所以记 warning、不抛。
    """
    for protocol, model_class in CHAT_MODELS.items():
        started = time.perf_counter()
        try:
            asyncio.run(model_class.warm_up())
        except Exception:  # noqa: BLE001 —— 预热只是优化，任何失败都只记录、不影响启动与其他协议
            log.warning(
                "llm_sdk_warm_up_failed",
                exc_info=True,
                extra={
                    "msg": "模型 SDK 预热失败，首次调用会在事件循环上初始化",
                    "data": {"protocol": protocol},
                },
            )
            continue
        log.info(
            "llm_sdk_warmed_up",
            extra={
                "msg": "模型 SDK 已预热",
                "data": {
                    "protocol": protocol,
                    "elapsed_ms": round((time.perf_counter() - started) * 1000),
                },
            },
        )


def classify_model_failure(exc: BaseException) -> ErrorKind | None:
    """把模型调用链路上的异常归到模型错误种类；不是模型错误时返回 ``None``。

    SDK 的异常交给各协议实现（各自只认自己 SDK 的异常类型、状态码与错误码）。SDK 只在发请求阶段把
    传输错误包成自己的异常；流读到一半断开（读超时、对端提前关闭、代理或 TLS 出错）漏出来的是 HTTP 库
    的原生异常，在这里归成超时或网络错误。沿异常链从外到内找第一个认得的。
    """
    for current in exception_chain(exc):
        if isinstance(current, InvalidModelResponse):
            return ErrorKind.MODEL_INVALID_RESPONSE
        for model_class in CHAT_MODELS.values():
            kind = model_class.classify_failure(current)
            if kind is not None:
                return kind
        if isinstance(current, httpx.TimeoutException | httpx2.TimeoutException | TimeoutError):
            return ErrorKind.MODEL_TIMEOUT
        if isinstance(current, httpx.TransportError | httpx2.TransportError | ConnectionError):
            return ErrorKind.MODEL_NETWORK_ERROR
    return None


def reasoning_text(message: Mapping[str, Any]) -> str | None:
    """一条 assistant 消息里可读的推理文本，没有时为 ``None``；只给观测用，由产生它的协议实现解读。"""
    state = replay_state(message)
    if state is None:
        return None
    origin, payload = state
    return CHAT_MODELS[origin.protocol].reasoning_text(payload)


def rename_tool_call(
    message: ChatCompletionAssistantMessageParam, position: int, call_id: str
) -> None:
    """把消息里第 ``position`` 个调用的 id 就地改成 ``call_id``；回放状态里对应的调用由产生它的协议实现一起改。"""
    calls = cast(list[ChatCompletionMessageFunctionToolCallParam], message["tool_calls"])
    calls[position]["id"] = call_id
    state = replay_state(message)
    if state is not None:
        origin, payload = state
        replace_replay_payload(
            message, CHAT_MODELS[origin.protocol].rename_call(payload, position, call_id)
        )
