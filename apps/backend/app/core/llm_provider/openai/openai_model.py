"""OpenAI 协议的聊天模型：请求参数、流事件到流帧的转换、用量与失败归类。"""

from __future__ import annotations

import json
from collections.abc import AsyncGenerator, Sequence
from typing import Any, Self

import httpx
import openai
from openai import AsyncOpenAI
from openai.lib.streaming.chat import ChatCompletionStreamState
from openai.types.chat import ChatCompletionMessageParam, ChatCompletionStreamOptionsParam
from openai.types.shared_params import ResponseFormatJSONObject

from app.common.config.constant import Constant
from app.common.http_proxy import proxied_async_client
from app.core.agents.resolved_model import ResolvedModel
from app.core.llm_provider.base.chat_model import ChatModel
from app.core.llm_provider.base.discovered_model import DiscoveredModel
from app.core.llm_provider.base.invalid_model_response import InvalidModelResponse
from app.core.llm_provider.base.model_response import ModelResponse, StopKind
from app.core.llm_provider.base.model_stream_frame import ModelStreamFrame
from app.core.llm_provider.base.model_usage import ModelUsage
from app.core.llm_provider.canonical_message import ReplayOrigin, attach_replay_state
from app.core.llm_provider.openai import openai_warm_up
from app.core.llm_provider.openai.openai_messages import assistant_message, request_messages
from app.core.tool.schemas.request_tools import RequestTools
from app.models.enums.error_kind import ErrorKind
from app.models.enums.reasoning_effort import REASONING_EFFORTS

# 厂商完成原因 → 归一；不认识的原因一律当作「没有正常收尾」，不把它误判成最终回复。
_STOP_KINDS: dict[str, StopKind] = {
    "stop": "end",
    "end": "end",
    "end_turn": "end",
    "eos": "end",
    "tool_calls": "tool_use",
    "function_call": "tool_use",
    "length": "truncated",
    "content_filter": "refusal",
}

# HTTP 状态码 → 模型错误种类；响应体里有认得的错误码时以错误码为准（见 ``_CODE_KINDS``），未命中的 5xx 归服务异常。
_STATUS_KINDS: dict[int, ErrorKind] = {
    400: ErrorKind.MODEL_INVALID_REQUEST,
    401: ErrorKind.MODEL_AUTH_FAILED,
    402: ErrorKind.MODEL_INSUFFICIENT_QUOTA,
    403: ErrorKind.MODEL_AUTH_FAILED,
    404: ErrorKind.MODEL_NOT_FOUND,
    405: ErrorKind.MODEL_NOT_FOUND,
    408: ErrorKind.MODEL_TIMEOUT,
    413: ErrorKind.MODEL_CONTEXT_WINDOW_EXCEEDED,
    422: ErrorKind.MODEL_INVALID_REQUEST,
    429: ErrorKind.MODEL_RATE_LIMITED,
}
_CODE_KINDS: dict[str, ErrorKind] = {
    "context_length_exceeded": ErrorKind.MODEL_CONTEXT_WINDOW_EXCEEDED,
    "insufficient_quota": ErrorKind.MODEL_INSUFFICIENT_QUOTA,
    "model_not_found": ErrorKind.MODEL_NOT_FOUND,
    "invalid_api_key": ErrorKind.MODEL_AUTH_FAILED,
    "content_filter": ErrorKind.MODEL_CONTENT_BLOCKED,
}


class OpenAIChatModel(ChatModel):
    """每次驱动独占 client 与模型参数；流式推理与支线的一次性生成共用连接。

    回放状态：响应消息上 SDK 不认识的扩展字段（各家的推理原文与签名，如 ``reasoning_content``、
    ``reasoning_details``）整份存为 payload，发回同一连接时原样并回消息。不按字段名挑选，新厂商的
    推理字段因此不用写代码。
    """

    def __init__(
        self, client: AsyncOpenAI, parameters: dict[str, Any], origin: ReplayOrigin
    ) -> None:
        self.client = client
        self.parameters = dict(parameters)
        self.origin = origin

    @classmethod
    def build(cls, settings: ResolvedModel) -> Self:
        """厂商参数只在这里适配。没有指定的偏好不进请求：显式 ``null`` 与不带参数在部分厂商那里不是一回事。"""
        extra: dict[str, Any] = {"thinking": {"type": "enabled"}}
        name = settings.model_name.lower()
        if "glm" in name:
            extra["thinking"]["clear_thinking"] = False
        if "minimax" in name:
            extra["reasoning_split"] = True
        if settings.reasoning_effort is not None:
            extra["reasoning_effort"] = settings.reasoning_effort
        glm_flash = "glm-5.3-flash" in name
        preferences = {
            "temperature": 1 if glm_flash else settings.temperature,
            "top_p": 0.95 if glm_flash else settings.top_p,
            "seed": Constant.LLM.SEED,
            "max_completion_tokens": settings.max_tokens,
        }
        return cls(
            cls._client(settings.base_url, settings.api_key, Constant.LLM.REQUEST_TIMEOUT_SECONDS),
            {
                "model": settings.model_name,
                "extra_body": extra,
                **{key: value for key, value in preferences.items() if value is not None},
            },
            ReplayOrigin(protocol=settings.protocol, connection_id=settings.connection_id),
        )

    @classmethod
    def for_warm_up(cls) -> Self:
        client = AsyncOpenAI(
            api_key="warm-up",
            base_url="http://warm-up.invalid/v1",
            max_retries=0,
            http_client=httpx.AsyncClient(transport=httpx.MockTransport(openai_warm_up.respond)),
        )
        return cls(client, {"model": "warm-up"}, ReplayOrigin(protocol="openai", connection_id=""))

    async def stream(
        self, messages: Sequence[ChatCompletionMessageParam], *, tools: RequestTools
    ) -> AsyncGenerator[ModelStreamFrame, None]:
        """流式推理。只发基础工具定义：延迟工具加载后模型照着 ``tool_search`` 的结果按名字直接调用。

        每条消息只带公共字段，加上这个连接自己留下的回放状态（``openai_messages.request_messages``）。
        聚合交给 SDK 的流状态；每个分片产出一帧，帧里的累计消息是新建的规范消息，与 SDK 内部的可变快照
        无关。不启用 SDK 自动结构化解析；调用身份的规范化归 context 的持久化入口，完整工具调用由业务准入
        处理。
        """
        state = ChatCompletionStreamState()
        stream = await self.client.chat.completions.create(
            **self.parameters,
            **self._tool_parameters(tools),
            messages=request_messages(messages, self.origin),
            stream=True,
            stream_options=ChatCompletionStreamOptionsParam(include_usage=True),
        )
        async with stream:
            async for chunk in stream:
                # SDK 会从同一分片派生 chunk、content.delta、工具参数 delta/done 等事件，这里只取
                # 聚合后的快照，分片本身直接读，避免重复消费。
                state.handle_chunk(chunk)
                snapshot = state.current_completion_snapshot
                if not snapshot.choices:
                    # 部分端点先发一片只有元数据、没有 choices 的分片：还没有响应可言，等下一片。
                    continue
                delta = chunk.choices[0].delta if chunk.choices else None
                yield ModelStreamFrame(
                    response=self._response(snapshot),
                    text_delta=(delta.content if delta else None) or "",
                    reasoning=bool(delta and (delta.model_extra or {}).get("reasoning_content")),
                    tool_delta=bool(delta and delta.tool_calls),
                )

    async def complete_json(
        self, messages: Sequence[ChatCompletionMessageParam], *, tools: RequestTools
    ) -> ModelResponse:
        """非流式 JSON 模式；带同一批工具定义以接上缓存前缀，用 ``tool_choice`` 禁止调用（没有工具时不带它）。"""
        tool_parameters = self._tool_parameters(tools)
        if tool_parameters:
            tool_parameters["tool_choice"] = "none"
        completion = await self.client.chat.completions.create(
            **self.parameters,
            **tool_parameters,
            messages=request_messages(messages, self.origin),
            stream=False,
            response_format=ResponseFormatJSONObject(type="json_object"),
        )
        # 非 JSON 的应答（如网站首页）SDK 不报错、原样当字符串返回。
        if isinstance(completion, str) or not completion.choices:
            raise InvalidModelResponse("completion has no choices")
        return self._response(completion)

    async def close(self) -> None:
        """释放连接池，等待用户期间不持有网络资源。"""
        await self.client.close()

    @classmethod
    def classify_failure(cls, exc: BaseException) -> ErrorKind | None:
        """只依据异常类型、状态码与响应体里的错误码判定，不解析报错文案（随厂商变化，不可靠）。"""
        if isinstance(exc, openai.APITimeoutError):
            return ErrorKind.MODEL_TIMEOUT
        if isinstance(exc, openai.APIConnectionError):
            return ErrorKind.MODEL_NETWORK_ERROR
        if isinstance(exc, openai.APIResponseValidationError):
            return ErrorKind.MODEL_INVALID_RESPONSE
        if isinstance(exc, openai.APIStatusError):
            if exc.code in _CODE_KINDS:
                return _CODE_KINDS[exc.code]
            if exc.status_code in _STATUS_KINDS:
                return _STATUS_KINDS[exc.status_code]
            return (
                ErrorKind.MODEL_SERVICE_ERROR if exc.status_code >= 500 else ErrorKind.MODEL_UNKNOWN
            )
        if isinstance(exc, openai.APIError):
            # 流里以事件形式到达的错误没有状态码，只有响应体里的错误码。
            return _CODE_KINDS.get(exc.code or "", ErrorKind.MODEL_UNKNOWN)
        if isinstance(exc, json.JSONDecodeError | UnicodeDecodeError):
            # 声明了 JSON 却解不出来的应答。
            return ErrorKind.MODEL_INVALID_RESPONSE
        return None

    @classmethod
    async def discover(cls, *, base_url: str, api_key: str) -> list[DiscoveredModel]:
        """``GET <base_url>/models``：每项必有模型名，能力按 ``_reported_capabilities`` 读，读不到的留给用户声明。"""
        client = cls._client(base_url, api_key, Constant.LLM.MODEL_DISCOVERY_TIMEOUT_SECONDS)
        try:
            # 不用 SDK 的分页模型：它假定应答一定是模型目录，遇到网页或别的 JSON 会在内部崩掉。
            payload = await client.get("/models", cast_to=object)
        finally:
            await client.close()
        records = payload.get("data") if isinstance(payload, dict) else None
        if not isinstance(records, list):
            raise InvalidModelResponse("model list has no data array")
        models: dict[str, DiscoveredModel] = {}
        for record in records:
            if not isinstance(record, dict) or not isinstance(record.get("id"), str):
                continue
            name = record["id"].strip()
            if name and name not in models:
                models[name] = DiscoveredModel(
                    model_name=name, **cls._reported_capabilities(record)
                )
        return list(models.values())

    @staticmethod
    def _reported_capabilities(record: dict[str, Any]) -> dict[str, Any]:
        """模型目录里厂商自报的能力；OpenAI 协议的标准目录只有模型名，这些是厂商的扩展字段。

        只认实测核对过的写法（DeepSeek：``name``、``context_window``、``input_modalities``、
        ``effort.supported_levels``），没出现或形状不对的那一项为 ``None``，由用户在配置页声明；读到的值
        只是预填，用户可改。档位字段出现了却没有认得的档位时为空（不发强度参数），不回落到默认档位——
        那会发出厂商不支持的档位。
        """
        name = record.get("name")
        window = record.get("context_window")
        modalities = record.get("input_modalities")
        effort = record.get("effort")
        levels = effort.get("supported_levels") if isinstance(effort, dict) else None
        return {
            "display_name": name.strip() if isinstance(name, str) and name.strip() else None,
            "context_window_k": window // 1000
            if isinstance(window, int) and window >= 1000
            else None,
            "supports_image": "image" in modalities if isinstance(modalities, list) else None,
            "effort_levels": (
                tuple(level for level in REASONING_EFFORTS if level in levels)
                if isinstance(levels, list)
                else None
            ),
        }

    @staticmethod
    def _client(base_url: str, api_key: str, timeout: float) -> AsyncOpenAI:
        """地址与 Key 都显式传入（``require_endpoint`` 保证非空），SDK 不再读 ``OPENAI_BASE_URL`` 等环境变量。"""
        return AsyncOpenAI(
            api_key=api_key,
            base_url=base_url,
            max_retries=Constant.LLM.MAX_RETRIES,
            timeout=timeout,
            http_client=proxied_async_client(base_url=base_url, timeout=timeout),
        )

    @staticmethod
    def _tool_parameters(tools: RequestTools) -> dict[str, Any]:
        """请求里的工具字段；没有工具时整段不带（部分厂商拒绝空 ``tools`` 或孤立的 ``parallel_tool_calls``）。"""
        if not tools.schemas:
            return {}
        return {
            "tools": [{"type": "function", "function": schema} for schema in tools.schemas],
            "parallel_tool_calls": True,
        }

    @classmethod
    def reasoning_text(cls, payload: Any) -> str | None:
        """观测看的推理文本：认得的推理字段（目前只有 ``reasoning_content``），其余扩展字段只回放、不解读。"""
        reasoning = payload.get("reasoning_content") if isinstance(payload, dict) else None
        return reasoning if isinstance(reasoning, str) else None

    @classmethod
    def rename_call(cls, payload: Any, position: int, call_id: str) -> Any:
        """扩展字段里没有调用 id，原样返回。"""
        return payload

    def _response(self, completion: Any) -> ModelResponse:
        """SDK 的完成对象或流式累计快照 → 归一响应；流式快照的字段可能尚未齐全。"""
        choice = completion.choices[0]
        # SDK 快照的静态类型只列完整原因，流被截断时运行时仍可能为 None。
        reason: str | None = choice.finish_reason
        message = assistant_message(choice.message)
        extensions = {
            key: value
            for key, value in (choice.message.model_extra or {}).items()
            if value is not None
        }
        attach_replay_state(message, self.origin, extensions)
        return ModelResponse(
            message=message,
            completion_id=completion.id,
            model=completion.model,
            stop=None if reason is None else _STOP_KINDS.get(reason, "truncated"),
            stop_reason=reason,
            usage=self._usage(completion.usage),
        )

    @staticmethod
    def _usage(value: Any) -> ModelUsage | None:
        """厂商用量 → 归一用量；缓存命中兼容两种写法（OpenAI 的明细对象、DeepSeek 的顶层字段）。"""
        if value is None:
            return None
        raw = value.model_dump(warnings=False)
        consumed = raw.get("prompt_tokens_details")
        produced = raw.get("completion_tokens_details")
        consumed = consumed if isinstance(consumed, dict) else {}
        produced = produced if isinstance(produced, dict) else {}
        cached = consumed.get("cached_tokens")
        return ModelUsage.of(
            input_tokens=raw.get("prompt_tokens"),
            output_tokens=raw.get("completion_tokens"),
            total_tokens=raw.get("total_tokens"),
            cache_hit_tokens=raw.get("prompt_cache_hit_tokens") if cached is None else cached,
            cache_write_tokens=consumed.get("cache_write_tokens"),
            reasoning_tokens=produced.get("reasoning_tokens"),
        )
