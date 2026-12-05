"""Session 停止当场打断模型请求（建连、等响应头、两帧之间）；真实 SDK stream 的读取与关闭都在驱动 task 里。"""

import asyncio
import json
from types import SimpleNamespace

import httpx
import pytest
from openai import APITimeoutError, AsyncOpenAI

from app.common.config.constant import Constant
from app.core.llm_provider.openai.openai_model import OpenAIChatModel
from app.core.workflow.cancel import drive_stop_scope
from app.core.workflow.cancel.drive_stop_scope import DriveStopScope
from app.core.workflow.cancel.run_cancellation_registry import (
    RunCancellationRegistry,
)
from app.core.workflow.execution_state.react_execution_state import ReactExecutionState
from app.core.workflow.execution_state.react_route import ReactRoute
from app.core.workflow.execution_state.run_usage_stats import RunUsageStats
from app.core.workflow.nodes import model_node, structured_output_node
from app.core.workflow.nodes import model_stream_state_machine as streaming_module
from app.core.workflow.nodes.node_outcome import RunStopped
from app.models.run.run_status import RunTransition
from tests.model_fixtures import OPENAI_ORIGIN
from tests.runtime_context_stub import run_state_stub, runtime_stub


class BlockingBody(httpx.AsyncByteStream):
    """用事件控制网络返回和关闭，不依赖 sleep 猜测取消时序。"""

    content_type = "text/event-stream"

    def __init__(self, *, first_chunk=False, boundary="chunk", hold_close=False):
        self.first_chunk = first_chunk
        self.boundary = boundary
        self.reading = asyncio.Event()
        self.resume_read = asyncio.Event()
        self.closing = asyncio.Event()
        self.closed = asyncio.Event()
        self.release_close = asyncio.Event()
        if not hold_close:
            self.release_close.set()
        self.read_task = None
        self.close_task = None

    @staticmethod
    def frame(content, finish_reason=None):
        return (
            "data: "
            + json.dumps(
                {
                    "id": "request-1",
                    "object": "chat.completion.chunk",
                    "created": 1,
                    "model": "test",
                    "choices": [
                        {
                            "index": 0,
                            "finish_reason": finish_reason,
                            "delta": {"role": "assistant", "content": content},
                        }
                    ],
                }
            )
            + "\n\n"
        ).encode()

    async def __aiter__(self):
        self.read_task = asyncio.current_task()
        if self.first_chunk:
            yield self.frame("{}")
        self.reading.set()
        await self.resume_read.wait()
        if self.boundary == "timeout":
            raise httpx.ReadTimeout("read timeout")
        if self.boundary == "chunk":
            yield self.frame("ignored after cancellation", "stop")
        if self.boundary == "complete":
            yield self.frame("", "stop")

    async def aclose(self):
        self.close_task = asyncio.current_task()
        self.closing.set()
        await self.release_close.wait()
        self.closed.set()


class BlockingCompletionBody(BlockingBody):
    """非流式响应必须整体读完；取消标记不会中断 SDK 的读取。"""

    content_type = "application/json"

    async def __aiter__(self):
        self.read_task = asyncio.current_task()
        self.reading.set()
        await self.resume_read.wait()
        if self.boundary == "timeout":
            raise httpx.ReadTimeout("read timeout")
        yield json.dumps(
            {
                "id": "request-1",
                "object": "chat.completion",
                "created": 1,
                "model": "test",
                "choices": [
                    {
                        "index": 0,
                        "finish_reason": "stop",
                        "message": {"role": "assistant", "content": "{}"},
                    }
                ],
            }
        ).encode()


def sdk_model(body):
    return OpenAIChatModel(
        AsyncOpenAI(
            api_key="test",
            max_retries=0,
            timeout=120,
            http_client=httpx.AsyncClient(
                transport=httpx.MockTransport(
                    lambda _: httpx.Response(
                        200, headers={"content-type": body.content_type}, stream=body
                    )
                )
            ),
        ),
        {"model": "test"},
        OPENAI_ORIGIN,
    )


def bind_node(monkeypatch, model):
    """只替换节点的存储和展示边界，网络读取使用真实 SDK。"""
    registry = RunCancellationRegistry()
    # 节点逐帧交来保存的累计响应，以及每次是否纳入模型上下文。
    snapshots, memberships, cancellations = [], [], []

    def save(response, **kwargs):
        snapshots.append(response)
        memberships.append(kwargs["include_in_context"])
        return SimpleNamespace(sequence=len(snapshots), turn=1, message=response.message)

    context = SimpleNamespace(
        load_message=lambda: [],
        save_model_response=save,
        final_reply=lambda _reply_tools: (
            [len(snapshots)],
            snapshots[-1].message.get("content") or "",
        ),
    )

    def transition_run(_run_id, transition, **kwargs):
        if transition is RunTransition.CANCEL:
            cancellations.append(kwargs)
        return SimpleNamespace(status=transition.target.value)

    runtime = runtime_stub(
        run=SimpleNamespace(id=7, session_id=1),
        session=SimpleNamespace(id=1, workspace_id=1),
        model=model,
        usage_stats=RunUsageStats(),
        run_state=run_state_stub(transition=transition_run),
        session_space=SimpleNamespace(take_runtime_notices=lambda **kw: None),
    )
    runtime.is_cancelled = lambda: registry.is_cancelled(7)
    monkeypatch.setattr(drive_stop_scope, "cancellation_registry", registry)
    runtime.stop_scope = lambda waiting: DriveStopScope(7, waiting)
    for module in (model_node, structured_output_node):
        monkeypatch.setattr(module, "_runtime_context", lambda: runtime)
    monkeypatch.setattr(model_node, "_message_context", lambda: context)
    monkeypatch.setattr(streaming_module, "_message_context", lambda: context)
    monkeypatch.setattr(structured_output_node, "_message_context", lambda: context)
    monkeypatch.setattr(streaming_module, "emit", lambda event: None)
    monkeypatch.setattr(model_node, "finish_reminder", lambda _rc, _context: None)
    state = ReactExecutionState(
        step_count=0,
        step_limit=3,
        next_node=ReactRoute.MODEL,
    )
    return SimpleNamespace(
        registry=registry,
        state=state,
        runtime=runtime,
        context=context,
        snapshots=snapshots,
        memberships=memberships,
        cancellations=cancellations,
    )


@pytest.mark.asyncio
@pytest.mark.parametrize("first_chunk", [False, True])
@pytest.mark.parametrize("from_thread", [False, True])
async def test_user_cancel_interrupts_the_waiting_read_and_closes_the_stream(
    monkeypatch, first_chunk, from_thread
):
    """模型迟迟不出下一帧时停止当场生效：不等 SDK 返回，关流仍在驱动 task 里、关完才落定。"""
    body = BlockingBody(first_chunk=first_chunk, hold_close=True)
    model = sdk_model(body)
    bound = bind_node(monkeypatch, model)
    driver = asyncio.create_task(model_node._model_node(bound.state))
    try:
        await asyncio.wait_for(body.reading.wait(), 1)
        if from_thread:
            await asyncio.to_thread(bound.registry.request_cancel, 7)
        else:
            bound.registry.request_cancel(7)
        # 读取一直没有恢复：打断来自信号本身，不是下一帧。
        await asyncio.wait_for(body.closing.wait(), 1)
        assert not body.resume_read.is_set()
        assert not driver.done()
        assert not bound.cancellations
        body.release_close.set()
        with pytest.raises(RunStopped):
            await asyncio.wait_for(driver, 1)
        assert body.closed.is_set()
        assert body.read_task is body.close_task is driver
        assert len(bound.cancellations) == 1
        assert [s.message["content"] for s in bound.snapshots] == (["{}"] if first_chunk else [])
        assert bound.memberships == [False] * len(bound.snapshots)
    finally:
        body.release_close.set()
        if not driver.done():
            driver.cancel()
            await asyncio.gather(driver, return_exceptions=True)
        await model.close()


@pytest.mark.asyncio
@pytest.mark.parametrize("cancel_at", ["reading", "closing"])
async def test_cancel_settles_after_part_flush(monkeypatch, cancel_at):
    """落定顺序不变：先刷出正文并收口，再收口工具预览，最后迁移 Run；不提升草稿。

    停在读取时关流由打断触发、照常关完；停在 SDK 收尾关流时打断落在关流上，截断它（连接被丢弃，不放回
    连接池），不再等它关完。
    """
    body = BlockingBody(first_chunk=True, boundary="complete", hold_close=True)
    model = sdk_model(body)
    bound = bind_node(monkeypatch, model)
    order = []
    monkeypatch.setattr(Constant.Workflow, "DEFAULT_TEXT_FLUSH_MIN_CHARS", 10000)
    monkeypatch.setattr(Constant.Workflow, "DEFAULT_TEXT_FLUSH_MAX_INTERVAL_SECONDS", 3600)

    def project(event):
        if event.type == "model_activity":
            return
        if cancel_at == "reading":
            assert body.closed.is_set()
        order.append(type(event).__name__)

    original_cancel_tools = streaming_module.ModelStreamStateMachine.cancel

    def cancel_tools(self):
        assert order == []
        result = original_cancel_tools(self)
        assert order == ["AssistantTextDeltaEvent", "AssistantPartClosedEvent"]
        order.append("cancel_tools")
        return result

    original_transition_run = bound.runtime.run_state.transition

    def cancel_run(run_id, transition, **kwargs):
        if transition is RunTransition.CANCEL:
            assert order[-1] == "cancel_tools"
            order.append("cancel_run")
        return original_transition_run(run_id, transition, **kwargs)

    monkeypatch.setattr(streaming_module, "emit", project)
    monkeypatch.setattr(streaming_module.ModelStreamStateMachine, "cancel", cancel_tools)
    bound.runtime.run_state.transition = cancel_run
    driver = asyncio.create_task(model_node._model_node(bound.state))
    try:
        await asyncio.wait_for(body.reading.wait(), 1)
        if cancel_at == "reading":
            bound.registry.request_cancel(7)
            await asyncio.wait_for(body.closing.wait(), 1)
            assert not driver.done()
            assert order == []
            body.release_close.set()
        else:
            body.resume_read.set()
            await asyncio.wait_for(body.closing.wait(), 1)
            bound.registry.request_cancel(7)
        with pytest.raises(RunStopped):
            await asyncio.wait_for(driver, 1)
        assert order == [
            "AssistantTextDeltaEvent",
            "AssistantPartClosedEvent",
            "cancel_tools",
            "cancel_run",
        ]
        assert len(bound.cancellations) == 1
        assert bound.snapshots
        assert bound.memberships == [False] * len(bound.snapshots)
    finally:
        body.release_close.set()
        if not driver.done():
            driver.cancel()
            await asyncio.gather(driver, return_exceptions=True)
        await model.close()


@pytest.mark.asyncio
@pytest.mark.parametrize("cancelled", [False, True])
async def test_waiting_for_headers_ends_by_whichever_comes_first(monkeypatch, cancelled):
    """等响应头时：停止先到就当场停下、不再等超时；没有停止时超时照常是失败。"""
    reading, resume_read = asyncio.Event(), asyncio.Event()

    async def handler(request):
        reading.set()
        await resume_read.wait()
        raise httpx.ReadTimeout("header timeout", request=request)

    model = OpenAIChatModel(
        AsyncOpenAI(
            api_key="test",
            max_retries=0,
            http_client=httpx.AsyncClient(transport=httpx.MockTransport(handler)),
        ),
        {"model": "test"},
        OPENAI_ORIGIN,
    )
    bound = bind_node(monkeypatch, model)
    driver = asyncio.create_task(model_node._model_node(bound.state))
    try:
        await asyncio.wait_for(reading.wait(), 1)
        if cancelled:
            await asyncio.to_thread(bound.registry.request_cancel, 7)
            with pytest.raises(RunStopped):
                await asyncio.wait_for(driver, 1)
            assert len(bound.cancellations) == 1
        else:
            assert not driver.done()
            resume_read.set()
            with pytest.raises(APITimeoutError):
                await asyncio.wait_for(driver, 1)
            assert not bound.cancellations
        assert bound.memberships == [False] * len(bound.snapshots)
    finally:
        await model.close()


@pytest.mark.asyncio
@pytest.mark.parametrize("user_cancel_first", [False, True])
async def test_executor_cancellation_still_waits_for_sdk_close(monkeypatch, user_cancel_first):
    body = BlockingBody(first_chunk=True, hold_close=True)
    model = sdk_model(body)
    bound = bind_node(monkeypatch, model)
    driver = asyncio.create_task(model_node._model_node(bound.state))
    try:
        await asyncio.wait_for(body.reading.wait(), 1)
        if user_cancel_first:
            bound.registry.request_cancel(7)
        driver.cancel()
        await asyncio.wait_for(body.closing.wait(), 1)
        assert not driver.done()
        body.release_close.set()
        with pytest.raises(asyncio.CancelledError):
            await driver
        assert body.closed.is_set()
        assert body.read_task is body.close_task is driver
        assert not bound.cancellations
        assert bound.memberships == [False] * len(bound.snapshots)
    finally:
        body.release_close.set()
        await model.close()


@pytest.mark.asyncio
@pytest.mark.parametrize("boundary", ["complete", "timeout"])
async def test_completed_run_structured_branch_ignores_late_cancel(monkeypatch, boundary):
    body = BlockingCompletionBody(boundary=boundary)
    model = sdk_model(body)
    bound = bind_node(monkeypatch, model)
    bound.runtime.agent = SimpleNamespace(
        structured_output=SimpleNamespace(name="result", json_schema={"type": "object"}),
        max_steps=10,
    )
    bound.runtime.structured_output_messages = [{"role": "assistant", "content": "自然回答"}]
    updates = []
    bound.runtime.run_state.update_completed_result = lambda _run_id, **kwargs: updates.append(
        kwargs
    )
    driver = asyncio.create_task(structured_output_node._structured_output_node(bound.state))
    try:
        await asyncio.wait_for(body.reading.wait(), 1)
        await asyncio.to_thread(bound.registry.request_cancel, 7)
        assert not driver.done()
        assert bound.snapshots == []
        assert not body.closed.is_set()
        body.resume_read.set()
        result = await asyncio.wait_for(driver, 1)
        assert result["next_node"] == ReactRoute.END
        assert body.closed.is_set()
        # 主线已 completed，迟到的 Run 取消信号不能改变支线结果或重新迁移状态。
        assert not bound.cancellations
        assert len(updates) == 1
        if boundary == "complete":
            assert updates[0]["final_output"] == "{}"
        else:
            assert updates[0]["end_reason"] == "structured_output_failed"
    finally:
        await model.close()


@pytest.mark.asyncio
async def test_cancel_during_input_resolution_does_not_open_request(monkeypatch):
    body = BlockingBody()
    model = sdk_model(body)
    bound = bind_node(monkeypatch, model)

    def load_message():
        # 附件解析已收口到 ``load_message``：取消发生在取上下文这条边界上。
        bound.registry.request_cancel(7)
        return []

    monkeypatch.setattr(bound.context, "load_message", load_message)
    try:
        with pytest.raises(RunStopped):
            await model_node._model_node(bound.state)
        assert not body.reading.is_set()
        assert len(bound.cancellations) == 1
    finally:
        await model.close()


@pytest.mark.asyncio
async def test_model_timeout_keeps_persisted_snapshot_excluded_from_context(monkeypatch):
    """网络失败前已有持久化输出，关闭流不会重复追加或提升为模型上下文。"""
    body = BlockingBody(first_chunk=True, boundary="timeout", hold_close=True)
    model = sdk_model(body)
    bound = bind_node(monkeypatch, model)
    driver = asyncio.create_task(model_node._model_node(bound.state))
    try:
        await asyncio.wait_for(body.reading.wait(), 1)
        assert len(bound.snapshots) == 1
        assert bound.memberships == [False]
        body.resume_read.set()
        await asyncio.wait_for(body.closing.wait(), 1)
        assert len(bound.snapshots) == 1
        body.release_close.set()
        with pytest.raises(httpx.ReadTimeout):
            await asyncio.wait_for(driver, 1)
        assert body.closed.is_set()
        assert [snapshot.message["content"] for snapshot in bound.snapshots] == ["{}"]
        assert bound.memberships == [False]
        assert not bound.cancellations
    finally:
        body.release_close.set()
        if not driver.done():
            driver.cancel()
            await asyncio.gather(driver, return_exceptions=True)
        await model.close()


@pytest.mark.asyncio
async def test_model_phase_clears_only_after_the_step_settles_the_run(monkeypatch):
    """阶段跟模型步而不是跟流：流结束后提交响应、落定 Run 都还在这一步里，清除排在落定之后。

    否则快照会出现「运行中、模型空闲、没有工具」的中间帧，前端在最终正文下闪一下「正在思考」。
    """
    body = BlockingBody(first_chunk=True, boundary="complete")
    model = sdk_model(body)
    bound = bind_node(monkeypatch, model)
    order: list[str] = []
    transition = bound.runtime.run_state.transition

    def record_transition(run_id, kind, **kwargs):
        order.append(f"transition:{kind.name}")
        return transition(run_id, kind, **kwargs)

    bound.runtime.run_state.transition = record_transition
    monkeypatch.setattr(
        streaming_module,
        "emit",
        lambda event: order.append(f"phase:{event.phase}") if event.type == "model_activity" else None,
    )
    driver = asyncio.create_task(model_node._model_node(bound.state))
    try:
        await asyncio.wait_for(body.reading.wait(), 1)
        body.resume_read.set()
        result = await asyncio.wait_for(driver, 1)
        assert result["next_node"] == ReactRoute.END
        assert order[-2:] == ["transition:COMPLETE", "phase:None"]
    finally:
        await model.close()
