"""Anthropic Messages 协议的聊天模型：请求参数、流事件的累计、用量与失败归类。

消息怎么转见 ``anthropic_messages``；这里管的是「怎么问、怎么收」。几条随协议而来的事实：

- Claude 5.x 的思考始终开启、不可关。推理原文不回传；工具调用之间的进度说明也在思考块里，请求选
  ``display: "updates"`` 只要这一类的文字，并进正文作为旁白（见 ``anthropic_messages.visible_text``）。
- 思考块带签名并绑定之前的整段请求；请求里显式选择
  ``drop_block``：之前的内容变了时丢掉失效的思考块继续，而不是让请求失败。按设计历史只追加，
  同一模型下不该发生丢弃，发生即说明有地方改写了已发出的历史（响应的 ``input_transformations``
  记日志暴露）。
- 采样参数（温度、Top P）不发：5.x 上带了就 400。
- 输出上限必填，且思考也计入，所以没配置时给一个够大的默认值。
"""

from __future__ import annotations

import copy
import logging
import re
from collections.abc import AsyncGenerator, Sequence
from typing import Any, Self

import anthropic
import httpx2
from anthropic import AsyncAnthropic
from openai.types.chat import ChatCompletionMessageParam

from app.common.config.constant import Constant
from app.common.config.logging.logger import log
from app.core.agents.resolved_model import ResolvedModel
from app.core.llm_provider.anthropic import anthropic_warm_up
from app.core.llm_provider.anthropic.anthropic_messages import (
    AnthropicRequest,
    assistant_message,
    tool_input,
)
from app.core.llm_provider.base.chat_model import ChatModel
from app.core.llm_provider.base.discovered_model import DiscoveredModel
from app.core.llm_provider.base.invalid_model_response import InvalidModelResponse
from app.core.llm_provider.base.model_response import ModelResponse, StopKind
from app.core.llm_provider.base.model_stream_frame import ModelStreamFrame
from app.core.llm_provider.base.model_usage import ModelUsage
from app.core.llm_provider.canonical_message import (
    ReplayOrigin,
    attach_replay_state,
    replay_payload,
)
from app.core.tool.schemas.request_tools import RequestTools
from app.models.enums.error_kind import ErrorKind
from app.models.enums.reasoning_effort import REASONING_EFFORTS
from app.common.http_proxy import proxied_async_client2

# 思考块绑定的处理方式可选（drop_block）；对话中途按值追加工具定义（MCP 工具）；只回传进度说明。
_BETAS = [
    "thinking-binding-controls-2026-08-01",
    "inline-tools-2026-09-15",
    "thinking-display-updates-2026-08-18",
]
_JSON_FENCE = re.compile(r"^```(?:json)?\s*\n(?P<body>.*)\n```$", re.DOTALL)
# 没配置输出上限时的默认值：思考与正文共用这个额度，各模型的上限都不低于它。
_DEFAULT_MAX_TOKENS = 64000

_STOP_KINDS: dict[str, StopKind] = {
    "end_turn": "end",
    "stop_sequence": "end",
    "tool_use": "tool_use",
    "max_tokens": "truncated",
    "refusal": "refusal",
    "model_context_window_exceeded": "context_full",
}

# 错误体里的 ``error.type`` → 模型错误种类；流里以事件到达的错误没有状态码，只能靠它。
_ERROR_TYPE_KINDS: dict[str, ErrorKind] = {
    "authentication_error": ErrorKind.MODEL_AUTH_FAILED,
    "permission_error": ErrorKind.MODEL_AUTH_FAILED,
    "billing_error": ErrorKind.MODEL_INSUFFICIENT_QUOTA,
    "not_found_error": ErrorKind.MODEL_NOT_FOUND,
    "request_too_large": ErrorKind.MODEL_CONTEXT_WINDOW_EXCEEDED,
    "rate_limit_error": ErrorKind.MODEL_RATE_LIMITED,
    "timeout_error": ErrorKind.MODEL_TIMEOUT,
    "invalid_request_error": ErrorKind.MODEL_INVALID_REQUEST,
    "api_error": ErrorKind.MODEL_SERVICE_ERROR,
    "overloaded_error": ErrorKind.MODEL_SERVICE_ERROR,
}
# 回传的思考块被服务端丢弃时，属于预期的原因：块绑定在产出它的模型与账号上。
_EXPECTED_DROPS = frozenset({"model_binding_mismatch", "organization_binding_mismatch"})
_STATUS_KINDS: dict[int, ErrorKind] = {
    400: ErrorKind.MODEL_INVALID_REQUEST,
    401: ErrorKind.MODEL_AUTH_FAILED,
    402: ErrorKind.MODEL_INSUFFICIENT_QUOTA,
    403: ErrorKind.MODEL_AUTH_FAILED,
    404: ErrorKind.MODEL_NOT_FOUND,
    408: ErrorKind.MODEL_TIMEOUT,
    413: ErrorKind.MODEL_CONTEXT_WINDOW_EXCEEDED,
    422: ErrorKind.MODEL_INVALID_REQUEST,
    429: ErrorKind.MODEL_RATE_LIMITED,
}


class AnthropicChatModel(ChatModel):
    """每次驱动独占 client 与请求参数。回放状态的 payload 是一条响应的原生块列表（含签名的思考块）。"""

    def __init__(
        self, client: AsyncAnthropic, parameters: dict[str, Any], origin: ReplayOrigin
    ) -> None:
        self.client = client
        self.parameters = dict(parameters)
        self.origin = origin

    @classmethod
    def build(cls, settings: ResolvedModel) -> Self:
        parameters: dict[str, Any] = {
            "model": settings.model_name,
            "max_tokens": settings.max_tokens or _DEFAULT_MAX_TOKENS,
            "thinking": {
                "type": "adaptive",
                "display": "updates",
                "block_binding": {"prefix_mismatch_behavior": "drop_block"},
            },
            "betas": _BETAS,
        }
        if settings.reasoning_effort is not None:
            # 各模型的默认档不同，有档位就显式发，免得同一个选择在不同模型上落到不同强度。
            parameters["output_config"] = {"effort": settings.reasoning_effort}
        return cls(
            cls._client(settings.base_url, settings.api_key, Constant.LLM.REQUEST_TIMEOUT_SECONDS),
            parameters,
            ReplayOrigin(protocol=settings.protocol, connection_id=settings.connection_id),
        )

    @classmethod
    def for_warm_up(cls) -> Self:
        client = AsyncAnthropic(
            api_key="warm-up",
            base_url="http://warm-up.invalid",
            max_retries=0,
            http_client=httpx2.AsyncClient(
                transport=httpx2.MockTransport(anthropic_warm_up.respond)
            ),
        )
        return cls(
            client,
            {"model": "warm-up", "max_tokens": _DEFAULT_MAX_TOKENS, "betas": _BETAS},
            ReplayOrigin(protocol="anthropic", connection_id=""),
        )

    async def stream(
        self, messages: Sequence[ChatCompletionMessageParam], *, tools: RequestTools
    ) -> AsyncGenerator[ModelStreamFrame, None]:
        """流式推理；系统提示词上放一个显式缓存断点，其余由请求顶层的自动缓存覆盖到最后一块。"""
        request = AnthropicRequest.build(messages, tools, origin=self.origin)
        async for frame in self._frames(request, cache_control={"type": "ephemeral"}):
            yield frame

    async def complete_json(
        self, messages: Sequence[ChatCompletionMessageParam], *, tools: RequestTools
    ) -> ModelResponse:
        """支线的一次性生成：同一批工具声明加 ``tool_choice: none``，接上主线的缓存前缀。

        仍走流式接口并读到结束：输出上限较大时，非流式请求会被 SDK 以「可能超时」拒绝。只输出 JSON 靠
        调用方末尾的指令约束，校验也在调用方。
        """
        request = AnthropicRequest.build(messages, tools, origin=self.origin, branch=True)
        choice = {"tool_choice": {"type": "none"}} if request.tools else {}
        response: ModelResponse | None = None
        async for frame in self._frames(request, **choice):
            response = frame.response
        if response is None:
            raise InvalidModelResponse("stream produced no frame")
        # 支线要的是 JSON：只取文本块（进度说明不算），并去掉模型偶尔包上的代码围栏——Anthropic 没有
        # JSON 模式，「只输出一个 JSON 值」靠这里兑现。
        text = "".join(
            block["text"]
            for block in replay_payload(response.message, self.origin) or []
            if block["type"] == "text"
        )
        fenced = _JSON_FENCE.match(text.strip())
        response.message["content"] = fenced.group("body") if fenced else text
        return response

    async def close(self) -> None:
        await self.client.close()

    @classmethod
    def classify_failure(cls, exc: BaseException) -> ErrorKind | None:
        """先看错误体里的类型（最准，流内错误也有），再看状态码；不解析报错文案，只有两个例外。

        输入超过上下文窗口（非 5.x 模型）与余额不足都以 400 加 ``invalid_request_error`` 报告，没有专门
        的类型，只能认文案里的固定短语；它们是用户最常遇到、处置方式又与「请求被拒」完全不同的两种失败。
        """
        if isinstance(exc, anthropic.APITimeoutError):
            return ErrorKind.MODEL_TIMEOUT
        if isinstance(exc, anthropic.APIConnectionError):
            return ErrorKind.MODEL_NETWORK_ERROR
        if isinstance(exc, anthropic.APIResponseValidationError):
            return ErrorKind.MODEL_INVALID_RESPONSE
        if not isinstance(exc, anthropic.APIError):
            return None
        if "prompt is too long" in exc.message:
            return ErrorKind.MODEL_CONTEXT_WINDOW_EXCEEDED
        if "credit balance" in exc.message:
            return ErrorKind.MODEL_INSUFFICIENT_QUOTA
        error = exc.body.get("error") if isinstance(exc.body, dict) else None
        kind = _ERROR_TYPE_KINDS.get(error.get("type", "")) if isinstance(error, dict) else None
        if kind is not None:
            return kind
        if isinstance(exc, anthropic.APIStatusError):
            if exc.status_code in _STATUS_KINDS:
                return _STATUS_KINDS[exc.status_code]
            if exc.status_code >= 500:
                return ErrorKind.MODEL_SERVICE_ERROR
        return ErrorKind.MODEL_UNKNOWN

    @classmethod
    async def discover(cls, *, base_url: str, api_key: str) -> list[DiscoveredModel]:
        """模型列表接口报的能力只是预填：官方接口逐项给出，兼容 Anthropic 的第三方地址往往不报，报不出的
        为 ``None``，由用户在配置页声明。

        只剔除接口明确说用不了的（已下线，或报了思考能力却不支持本实现总会发出的自适应思考）；没报的照样列出，
        能不能用交给保存前的测试裁决——按「没报就是不支持」剔除会让兼容地址一个模型也列不出来。
        """
        client = cls._client(base_url, api_key, Constant.LLM.MODEL_DISCOVERY_TIMEOUT_SECONDS)
        try:
            listed = [model async for model in client.models.list(limit=100)]
        finally:
            await client.close()
        models: list[DiscoveredModel] = []
        for model in listed:
            capabilities = (
                None
                if model.capabilities is None
                else model.capabilities.model_dump(exclude_none=True)
            )
            if model.lifecycle == "retired":
                continue
            if capabilities is None:
                models.append(DiscoveredModel(model_name=model.id, display_name=model.display_name))
                continue
            thinking = capabilities.get("thinking", {}).get("types", {})
            if not thinking.get("adaptive", {}).get("supported"):
                continue
            effort = capabilities.get("effort", {})
            models.append(
                DiscoveredModel(
                    model_name=model.id,
                    display_name=model.display_name,
                    context_window_k=model.max_input_tokens // 1000
                    if model.max_input_tokens
                    else None,
                    supports_image=bool(capabilities.get("image_input", {}).get("supported")),
                    effort_levels=tuple(
                        level
                        for level in REASONING_EFFORTS
                        if isinstance(effort.get(level), dict) and effort[level].get("supported")
                    ),
                )
            )
        return models

    @classmethod
    def reasoning_text(cls, payload: Any) -> str | None:
        """各思考块里回传的文字（工具调用之间的进度说明；推理原文不回传），块之间空一行。"""
        thoughts = [
            block["thinking"]
            for block in payload
            if block.get("type") == "thinking" and block.get("thinking")
        ]
        return "\n\n".join(thoughts) or None

    @classmethod
    def rename_call(cls, payload: Any, position: int, call_id: str) -> Any:
        """规范调用与原生 ``tool_use`` 块同序一一对应（两者来自同一批块），按位置改对应块的 id。"""
        renamed = copy.deepcopy(payload)
        [block for block in renamed if block["type"] == "tool_use"][position]["id"] = call_id
        return renamed

    @staticmethod
    def _client(base_url: str, api_key: str, timeout: float) -> AsyncAnthropic:
        """Key 与地址都显式传入，SDK 就不再读任何凭据或地址环境变量（后端继承了用户登录 shell 的环境，
        接网关的人常设 ``ANTHROPIC_BASE_URL``、``ANTHROPIC_API_KEY``）：请求只发到界面上写的地方、只用
        连接里的 Key。两者非空由 ``require_endpoint`` 保证，不回落到官方地址。
        """
        return AsyncAnthropic(
            api_key=api_key,
            base_url=base_url,
            max_retries=Constant.LLM.MAX_RETRIES,
            timeout=timeout,
            http_client=proxied_async_client2(timeout=timeout),
        )

    async def _frames(
        self, request: AnthropicRequest, **extra: Any
    ) -> AsyncGenerator[ModelStreamFrame, None]:
        """发请求并把原始流事件累计成流帧；工具声明为空时整段不带。"""
        body: dict[str, Any] = {
            **self.parameters,
            **extra,
            "system": request.system,
            "messages": request.messages,
        }
        if request.tools:
            body["tools"] = request.tools
        accumulated = _StreamedMessage(self.origin)
        shown = ""
        stream = await self.client.beta.messages.create(**body, stream=True)
        async with stream:
            async for event in stream:
                thinking, tool = accumulated.apply(event)
                response = accumulated.response()
                # 正文只在末尾增长（见 ``visible_text``），这一片带来的正文就是前后之差。
                text = response.message["content"]
                yield ModelStreamFrame(
                    response=response,
                    text_delta=text[len(shown) :],
                    reasoning=thinking,
                    tool_delta=tool,
                )
                shown = text
        accumulated.report_transformations(self.parameters["model"])


class _StreamedMessage:
    """把一次响应的原始流事件累计成原生块列表、各调用的原始参数串、结束原因与用量。

    自己累计而不用 SDK 的流快照：要原样保存厂商给的块（回放靠它），还要拿到调用参数的原始字符串——
    被截断的调用只有半截 JSON，规范格式要求照原样保存、由执行层判定。
    """

    def __init__(self, origin: ReplayOrigin) -> None:
        self.origin = origin
        self.completion_id: str | None = None
        self.model: str | None = None
        self.blocks: list[dict[str, Any]] = []
        # tool_use 块下标 → 已收到的参数串。
        self.arguments: dict[int, str] = {}
        self.stop_reason: str | None = None
        self.stop_detail: str | None = None
        self.usage: dict[str, Any] = {}
        self.transformations: list[Any] = []

    def apply(self, event: Any) -> tuple[bool, bool]:
        """并入一个事件，返回这一片是不是 ``(在思考, 工具调用增量)``。

        思考块开始与签名到达算在思考；思考块里的文字是进度说明（推理原文不回传），属于正文，不算。
        """
        if event.type == "message_start":
            message = event.message.model_dump(mode="json", exclude_none=True)
            self.completion_id, self.model = message.get("id"), message.get("model")
            self.usage.update(message.get("usage") or {})
            self.transformations = message.get("input_transformations") or []
        elif event.type == "content_block_start":
            block = event.content_block.model_dump(mode="json", exclude_none=True)
            self.blocks.append(block)
            if block["type"] == "tool_use":
                self.arguments[event.index] = ""
            return block["type"] in {"thinking", "redacted_thinking"}, block["type"] == "tool_use"
        elif event.type == "content_block_delta":
            block, delta = self.blocks[event.index], event.delta
            if delta.type == "text_delta":
                block["text"] += delta.text
            elif delta.type == "thinking_delta":
                block["thinking"] += delta.thinking
            elif delta.type == "signature_delta":
                block["signature"] = delta.signature
                return True, False
            elif delta.type == "input_json_delta":
                self.arguments[event.index] += delta.partial_json
                return False, True
            elif delta.type == "citations_delta":
                block.setdefault("citations", []).append(
                    delta.citation.model_dump(mode="json", exclude_none=True)
                )
        elif event.type == "content_block_stop":
            if self.blocks[event.index]["type"] == "tool_use":
                # 没有参数的工具一片增量都不发，补成空对象。输出到上限时块照样收尾，参数可能只有半截：
                # 原始串原样留给执行层判定，原生块里放稳定的占位（见 ``tool_input``）。
                raw = self.arguments[event.index] or "{}"
                self.arguments[event.index] = raw
                self.blocks[event.index]["input"] = tool_input(raw)
        elif event.type == "message_delta":
            delta = event.delta.model_dump(mode="json", exclude_none=True)
            self.stop_reason = delta.get("stop_reason")
            details = delta.get("stop_details") or {}
            self.stop_detail = details.get("explanation") or details.get("category")
            # 这里的用量是到目前为止的累计全量，覆盖 message_start 里只有输入的那一份。
            self.usage.update(event.usage.model_dump(mode="json", exclude_none=True))
        return False, False

    def response(self) -> ModelResponse:
        # 只有空白的文本块不保存：回放时 Anthropic 拒绝这样的块。下标随之变化，参数串按新下标对齐。
        kept = [
            (index, block)
            for index, block in enumerate(self.blocks)
            if block["type"] != "text" or block["text"].strip()
        ]
        message = assistant_message(
            [copy.deepcopy(block) for _, block in kept],
            {
                position: self.arguments[index]
                for position, (index, _) in enumerate(kept)
                if index in self.arguments
            },
        )
        native = [dict(block) for _, block in kept]
        if self.stop_reason is not None:
            # 响应已结束还没有签名的思考块，是被输出上限截在中途的：回放会被拒，从原生块里去掉
            # （已经流给用户的文字仍留在正文里）。流还没结束时签名只是没到，不能去。
            native = [
                block for block in native if block["type"] != "thinking" or block.get("signature")
            ]
        attach_replay_state(message, self.origin, copy.deepcopy(native))
        return ModelResponse(
            message=message,
            completion_id=self.completion_id,
            model=self.model,
            stop=None
            if self.stop_reason is None
            else _STOP_KINDS.get(self.stop_reason, "truncated"),
            stop_reason=self.stop_reason,
            stop_detail=self.stop_detail,
            usage=self._usage(),
        )

    def _usage(self) -> ModelUsage | None:
        """Anthropic 的 ``input_tokens`` 只是没走缓存的余量，输入总量要把读缓存与写缓存加回来。"""
        if not self.usage:
            return None
        read = self.usage.get("cache_read_input_tokens")
        written = self.usage.get("cache_creation_input_tokens")
        fresh = self.usage.get("input_tokens")
        return ModelUsage.of(
            input_tokens=None if fresh is None else fresh + (read or 0) + (written or 0),
            output_tokens=self.usage.get("output_tokens"),
            cache_hit_tokens=read,
            cache_write_tokens=written,
            reasoning_tokens=(self.usage.get("output_tokens_details") or {}).get("thinking_tokens"),
        )

    def report_transformations(self, model: str) -> None:
        """服务端丢弃了回传的思考块时记日志。

        换模型、换账号后旧块被丢是预期行为（``_EXPECTED_DROPS``）；其余原因说明已发出的历史被改写了，
        是本仓的缺陷，记 error。丢弃只影响模型能否接着之前的思路，请求本身照常完成。一个块同时不满足
        几项绑定时服务端只报一项，所以换过模型的会话里这条 info 不能排除历史也被改写过。
        """
        if not self.transformations:
            return
        expected = all(
            isinstance(item, dict) and item.get("reason") in _EXPECTED_DROPS
            for item in self.transformations
        )
        log.log(
            logging.INFO if expected else logging.ERROR,
            "anthropic_input_transformed",
            extra={
                "msg": "换模型或账号后旧思考块被丢弃"
                if expected
                else "回传的思考块被丢弃：已发出的历史被改写",
                "data": {"model": model, "transformations": self.transformations},
            },
        )
