"""真实 SDK 流到流帧的边界：单次响应的网络流必须关闭，调用身份照 SDK 聚合，准入不属于模型实现。"""

import json

import httpx
import pytest
from openai import AsyncOpenAI

from app.core.llm_provider.openai.openai_model import OpenAIChatModel
from tests.model_fixtures import NO_TOOLS, OPENAI_ORIGIN


class ResponseBody(httpx.AsyncByteStream):
    """记录网络流关闭；测试不得用关闭 client 代替关闭单次响应。"""

    def __init__(self, choices):
        self.choices = choices
        self.closed = False

    async def __aiter__(self):
        for choices in self.choices:
            chunk = {
                "id": "response",
                "created": 1,
                "model": "test",
                "object": "chat.completion.chunk",
                "choices": choices,
            }
            yield ("data: " + json.dumps(chunk) + "\n\n").encode()
        yield b"data: [DONE]\n\n"

    async def aclose(self):
        self.closed = True


def _model(body):
    return OpenAIChatModel(
        AsyncOpenAI(
            api_key="test",
            http_client=httpx.AsyncClient(
                transport=httpx.MockTransport(
                    lambda _: httpx.Response(
                        200, headers={"content-type": "text/event-stream"}, stream=body
                    )
                )
            ),
        ),
        {"model": "test"},
        OPENAI_ORIGIN,
    )


@pytest.mark.asyncio
async def test_multiple_choices_collapse_to_the_first_candidate():
    """厂商给了多个候选时，流帧只取第一个：workflow 不支持多候选。"""
    body = ResponseBody(
        [
            [
                {
                    "index": index,
                    "delta": {"role": "assistant", "content": text},
                    "finish_reason": "stop",
                }
                for index, text in enumerate(["first", "second"])
            ],
        ]
    )
    model = _model(body)
    try:
        frames = [frame async for frame in model.stream([], tools=NO_TOOLS)]
        assert body.closed
        assert [(f.text_delta, f.response.message["content"], f.response.stop) for f in frames] == [
            ("first", "first", "end")
        ]
    finally:
        await model.close()


@pytest.mark.asyncio
async def test_chunk_without_choices_before_content_does_not_break_the_stream():
    """首片不带候选（部分厂商先发一片只有元数据的分片）时流照常进行，响应只来自后面的分片。"""
    body = ResponseBody(
        [
            [],
            [
                {
                    "index": 0,
                    "delta": {"role": "assistant", "content": "first"},
                    "finish_reason": "stop",
                }
            ],
        ]
    )
    model = _model(body)
    try:
        frames = [frame async for frame in model.stream([], tools=NO_TOOLS)]
        assert body.closed
        assert frames[-1].response.message["content"] == "first"
        assert frames[-1].response.stop == "end"
        assert "".join(frame.text_delta for frame in frames) == "first"
    finally:
        await model.close()


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "ids, expected", [(["c", "1"], "c1"), (["c1", "c1"], "c1c1"), ([None, None], "")]
)
async def test_tool_id_deltas_are_not_rewritten_or_suppressed(monkeypatch, ids, expected):
    """ID 完全遵循 SDK 增量拼接；缺失身份的调用不进规范消息。"""
    chunks = []
    for index, call_id in enumerate(ids):
        call = {"index": 0, "function": {"arguments": "{" if index == 0 else "}"}}
        if index == 0:
            call.update(type="function")
            call["function"]["name"] = "read_file"
        if call_id is not None:
            call["id"] = call_id
        chunks.append(
            [
                {
                    "index": 0,
                    "delta": {"role": "assistant", "tool_calls": [call]},
                    "finish_reason": None if index == 0 else "tool_calls",
                }
            ]
        )
    body = ResponseBody(chunks)
    model = _model(body)
    try:
        frames = [frame async for frame in model.stream([], tools=NO_TOOLS)]
        assert body.closed
        # 每一片都带调用增量，哪怕这一片没有 id。
        assert [frame.tool_delta for frame in frames] == [True, True]
        message = frames[-1].response.message
        if expected:
            assert message["tool_calls"][0]["id"] == expected
            assert message["tool_calls"][0]["function"]["arguments"] == "{}"
        else:
            assert "tool_calls" not in message
    finally:
        await model.close()
