"""模型边界的测试夹具：用厂商（OpenAI SDK）原生字段写脚本，交给真实的 ``OpenAIChatModel`` 产出流帧与归一响应。

聚合、完成原因与用量的归一、残缺调用的过滤都走生产实现，夹具不复制它们；替换掉的只有网络——
``_ScriptedClient`` 顶替 ``AsyncOpenAI``，按脚本交回 SDK 的分片或完成对象。真实 HTTP 往返另由
``test_openai_model`` 用 MockTransport 覆盖。

脚本化 client 的 ``await`` 从不真正挂起，所以夹具可以同步推进协程（``_settle``），节点测试与模型替身
在同步或异步上下文里都能直接用。
"""

from collections.abc import Awaitable, Iterable, Iterator
from types import SimpleNamespace
from typing import Any

from openai.lib.streaming.chat import ParsedChatCompletionSnapshot
from openai.types import CompletionUsage
from openai.types.chat import ChatCompletionChunk, ParsedChatCompletionMessage
from openai.types.chat.parsed_chat_completion import ParsedChoice

from app.core.llm_provider.base.model_response import ModelResponse
from app.core.llm_provider.base.model_stream_frame import ModelStreamFrame
from app.core.llm_provider.canonical_message import ReplayOrigin
from app.core.llm_provider.openai.openai_model import OpenAIChatModel
from app.core.tool.schemas.request_tools import RequestTools

# 不带任何工具定义的请求工具集：夹具与只测模型边界的用例共用。
NO_TOOLS = RequestTools(schemas=(), admitted=frozenset())


def request_tools(*schemas: dict[str, Any]) -> RequestTools:
    """带基础工具定义的请求工具集；准入名单取这些工具的名字。"""
    return RequestTools(
        schemas=tuple(schemas),  # type: ignore[arg-type]
        admitted=frozenset(schema["name"] for schema in schemas),
    )


class _ScriptedStream:
    """SDK 流对象的替身：``async with`` 与 ``async for`` 都立即返回。"""

    def __init__(self, chunks: Iterable[ChatCompletionChunk]) -> None:
        self._chunks = iter(chunks)

    async def __aenter__(self) -> "_ScriptedStream":
        return self

    async def __aexit__(self, *_exc: object) -> None:
        return None

    def __aiter__(self) -> "_ScriptedStream":
        return self

    async def __anext__(self) -> ChatCompletionChunk:
        try:
            return next(self._chunks)
        except StopIteration:
            raise StopAsyncIteration from None


class _ScriptedClient:
    """``AsyncOpenAI`` 的替身：只实现 ``chat.completions.create``，按 ``stream`` 参数交回脚本。"""

    def __init__(
        self, *, chunks: Iterable[ChatCompletionChunk] = (), completion: Any = None
    ) -> None:
        self._chunks = chunks
        self._completion = completion
        self.chat = SimpleNamespace(completions=SimpleNamespace(create=self._create))

    async def _create(self, *, stream: bool, **_parameters: Any) -> Any:
        return _ScriptedStream(self._chunks) if stream else self._completion


def _settle(awaitable: Awaitable[Any]) -> Any:
    """同步跑完一个不会挂起的协程；真的挂起说明脚本化 client 被换成了会等待的实现。"""
    stepper = awaitable.__await__()
    try:
        stepper.send(None)
    except StopIteration as done:
        return done.value
    raise AssertionError("脚本化模型不应挂起")


def _chunk(
    choices: list[dict[str, Any]], usage: dict[str, Any] | None = None
) -> ChatCompletionChunk:
    """SDK 解析网络分片用的是不校验的 ``construct``，所以厂商自定义的完成原因能原样到达归一边界。"""
    return ChatCompletionChunk.construct(
        id="completion-test",
        created=1,
        model="test",
        object="chat.completion.chunk",
        choices=choices,
        **({} if usage is None else {"usage": usage}),
    )


# 测试里 OpenAI 协议模型所属的连接：它产出的回放状态以此为来源。
OPENAI_ORIGIN = ReplayOrigin(protocol="openai", connection_id="test")


def sdk_completion(
    content: str | None = "",
    *,
    finish_reason: str | None = "stop",
    tool_calls: list[dict[str, Any]] | None = None,
    usage: dict[str, Any] | None = None,
    **extensions: Any,
) -> ParsedChatCompletionSnapshot:
    """厂商视角的一次完整响应（SDK 完成对象）；参数都是 SDK 原生字段，``extensions`` 是消息上厂商的扩展
    字段（如 ``reasoning_content``）。

    用 ``model_construct`` 是为了能表达接口文档之外的形状（没有完成原因、空 id 的调用残片），
    这些正是归一边界要兜住的输入。
    """
    message: dict[str, Any] = {"role": "assistant", "content": content}
    if tool_calls is not None:
        message["tool_calls"] = tool_calls
    message.update(extensions)
    return ParsedChatCompletionSnapshot.model_construct(
        id="completion-test",
        created=1,
        model="test",
        object="chat.completion",
        choices=[
            ParsedChoice.model_construct(
                index=0,
                finish_reason=finish_reason,
                message=ParsedChatCompletionMessage.model_validate(message),
            )
        ],
        usage=CompletionUsage.model_construct(**usage) if usage is not None else None,
    )


def model_response(
    content: str | None = "",
    *,
    finish_reason: str | None = "stop",
    tool_calls: list[dict[str, Any]] | None = None,
    usage: dict[str, Any] | None = None,
    **extensions: Any,
) -> ModelResponse:
    """一次完整响应归一后的样子：``sdk_completion`` 的厂商响应经真实的 ``complete_json`` 归一。

    每次调用都是新对象，``message`` 可以放心交给会就地改它的持有方（context 冻结调用 id）。
    """
    completion = sdk_completion(
        content,
        finish_reason=finish_reason,
        tool_calls=tool_calls,
        usage=usage,
        **extensions,
    )
    model = OpenAIChatModel(_ScriptedClient(completion=completion), {}, OPENAI_ORIGIN)  # type: ignore[arg-type]
    return _settle(model.complete_json([], tools=NO_TOOLS))


def stream_frames(
    deltas: Iterable[dict[str, Any]],
    *,
    finish_reason: str | None = "stop",
    usage: dict[str, Any] | None = None,
) -> Iterator[ModelStreamFrame]:
    """按网络顺序把厂商增量交给真实的 ``OpenAIChatModel.stream``，逐帧产出流帧。

    每个增量一片，之后是只带完成原因的收尾片（``finish_reason=None`` 表示流被截断、没拿到原因），
    ``usage`` 给了就再跟一片只带用量的分片（``stream_options.include_usage`` 的形状）。
    """
    chunks = [
        _chunk([{"index": 0, "delta": {"role": "assistant", **delta}, "finish_reason": None}])
        for delta in deltas
    ]
    chunks.append(_chunk([{"index": 0, "delta": {}, "finish_reason": finish_reason}]))
    if usage is not None:
        chunks.append(_chunk([], usage))
    model = OpenAIChatModel(_ScriptedClient(chunks=chunks), {}, OPENAI_ORIGIN)  # type: ignore[arg-type]
    frames = model.stream([], tools=NO_TOOLS)
    try:
        while True:
            try:
                frame = _settle(frames.__anext__())
            except StopAsyncIteration:
                return
            yield frame
    finally:
        _settle(frames.aclose())
