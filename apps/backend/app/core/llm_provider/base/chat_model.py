"""一次驱动独占的模型连接契约。"""

from __future__ import annotations

from abc import ABC, abstractmethod
from collections.abc import AsyncGenerator, Sequence
from typing import Any, Self

from openai.types.chat import ChatCompletionMessageParam

from app.core.agents.resolved_model import ResolvedModel
from app.core.llm_provider.base.discovered_model import DiscoveredModel
from app.core.llm_provider.base.model_response import ModelResponse
from app.core.llm_provider.base.model_stream_frame import ModelStreamFrame
from app.core.tool.schemas.request_tools import RequestTools
from app.models.enums.error_kind import ErrorKind


class ChatModel(ABC):
    """一次驱动独占的模型连接：流式推理、支线的一次性 JSON 生成，以及这种协议自己的事实。

    工具不绑在实例上，每次请求由调用方传入整个 ``RequestTools``（一次驱动内延迟工具会陆续加载），
    怎么把它发给厂商由各协议决定。实例方法抛出的是厂商 SDK 的异常，归类经 ``classify_failure``。
    """

    @classmethod
    @abstractmethod
    def build(cls, settings: ResolvedModel) -> Self:
        """按已解析的模型构造 client 与请求参数；只做本地构造，不发请求。"""

    @abstractmethod
    def stream(
        self, messages: Sequence[ChatCompletionMessageParam], *, tools: RequestTools
    ) -> AsyncGenerator[ModelStreamFrame, None]:
        """流式推理；``messages`` 是规范消息（含系统提示词行），每帧带累计响应。"""

    @abstractmethod
    async def complete_json(
        self, messages: Sequence[ChatCompletionMessageParam], *, tools: RequestTools
    ) -> ModelResponse:
        """支线用的一次性生成：要求只输出一个 JSON 值、不许调用工具。

        带与主线相同的 ``tools`` 是为了接上提示词缓存前缀；JSON 与 schema 的校验归调用方。
        """

    @abstractmethod
    async def close(self) -> None:
        """释放连接池。"""

    @classmethod
    @abstractmethod
    def classify_failure(cls, exc: BaseException) -> ErrorKind | None:
        """把这种协议的 SDK 异常归到模型错误种类；不是它的异常返回 ``None``。"""

    @classmethod
    @abstractmethod
    async def discover(cls, *, base_url: str, api_key: str) -> list[DiscoveredModel]:
        """列出这个连接下可用的模型；失败时抛 SDK 异常，由调用方经 ``classify_failure`` 归类。"""

    @classmethod
    @abstractmethod
    def reasoning_text(cls, payload: Any) -> str | None:
        """这种协议的回放状态里给观测看的推理文本；没有时为 ``None``。只读、不参与请求。"""

    @classmethod
    @abstractmethod
    def rename_call(cls, payload: Any, position: int, call_id: str) -> Any:
        """规范消息里第 ``position`` 个调用改名为 ``call_id`` 后，回放状态的新 payload（不改入参）。

        payload 里带调用 id 的协议必须跟着改：回放时原生调用与规范的工具结果按 id 对应。
        """
