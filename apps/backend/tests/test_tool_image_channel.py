"""工具产出图片的通用通道：存图、准入、就地写入 context、渲染与请求时解析。

用一个测试替身工具验证，不依赖浏览器：任何工具只要「拿到字节 → ``save_image`` →
``tool_success(images=...)``」，图片就能进模型；看不了图的模型由 observe 一处换成说明。
"""

from __future__ import annotations

import base64
from io import BytesIO
from pathlib import Path
from types import SimpleNamespace

import pytest
from PIL import Image
from pydantic import BaseModel, ConfigDict

import app.core.context.vision_input as vision_input
import app.core.workflow.node_helper.tool_observation_projection as projection
from app.core.tool.execute.tool_access_gate import ToolAccessGate
from app.core.tool.results.tool_error import tool_error
from app.core.tool.results.tool_success import tool_success
from app.core.tool.schemas import ToolCall, ToolDefinition, ToolExecutionContext
from app.core.tool.schemas.request_tools import RequestTools
from app.core.tool.tool_registry import ToolRegistry
from app.core.workflow.execution_state.tool_batch import ToolBatch
from app.core.workflow.message_queue.session_message import MODEL_INPUT_BODIES, ToolImageBody
from app.service.attachment.attachment_service import AttachmentService


def _png(color: tuple[int, int, int] = (200, 30, 30)) -> bytes:
    stream = BytesIO()
    Image.new("RGB", (8, 5), color).save(stream, format="PNG")
    return stream.getvalue()


def _service(root: Path) -> AttachmentService:
    service = AttachmentService.__new__(AttachmentService)
    service._workspaces = SimpleNamespace(
        get_workspace=lambda _workspace_id: SimpleNamespace(root_path=str(root))
    )
    return service


def test_saved_tool_image_reaches_the_model_request(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    service = _service(tmp_path)

    saved = service.save_image(7, _png(), "screenshot.png")
    again = service.save_image(7, _png(), "other-name.png")

    # 与上传同一套发布规则：按规范化字节去重，落在同一个工作区附件目录。
    assert again.descriptor.asset_id == saved.descriptor.asset_id
    assert saved.path == f".cosir/Attachment/{saved.descriptor.asset_id}.png"
    assert len(list((tmp_path / ".cosir" / "Attachment").glob("*.png"))) == 1

    message, metadata = ToolImageBody(
        tool_call_id="call-1", tool_name="demo_capture", image_paths=[saved.path]
    ).render()
    assert metadata.kind == "tool_image"
    assert metadata.tool_call_id == "call-1"

    monkeypatch.setattr(vision_input, "AttachmentService", lambda: service)
    [resolved] = vision_input.resolve_messages_for_model([message], workspace_id=7)
    text, image = resolved["content"]
    assert text["type"] == "text"
    # ``time`` 是投递时间，随执行而变：只固定标签形状与归属字段。
    assert text["text"].startswith('<tool_image time="')
    assert text["text"].endswith('tool_call_id="call-1" tool_name="demo_capture" />')
    url = image["image_url"]["url"]
    assert url.startswith("data:image/png;base64,")
    assert base64.b64decode(url.split(",", 1)[1]).startswith(b"\x89PNG")


class _NoArgs(BaseModel):
    model_config = ConfigDict(extra="forbid")


def test_gate_does_not_judge_image_capability() -> None:
    """看不看得了图只在 observe 一处处理（``withhold_unviewable_images``）：门禁不按模型能力拒绝出图工具。"""
    definition = ToolDefinition(
        name="demo_capture",
        group="测试",
        description="capture",
        handler=lambda **_: None,
        args_model=_NoArgs,
    )
    agent = SimpleNamespace(model=SimpleNamespace(supports_image=False))
    context = ToolExecutionContext(
        session_id=1, workspace_id=1, workspace_root=Path("."), step_id="s", run_id=1, agent=agent
    )
    gate = ToolAccessGate(ToolRegistry([definition]))
    outcome = gate.evaluate(
        ToolCall("demo_capture", "{}", "call-1"),
        context,
        RequestTools(schemas=(), admitted=frozenset({"demo_capture"})),
    )
    assert outcome.denial is None


# 目的：图片是调用结果、就地落库；潜在缺陷：经 mailbox 时同批有工具挂起，图片在并入前随执行丢弃。
def test_observe_writes_images_into_context_only_for_successful_observations(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    written: list[tuple[dict, object, bool]] = []
    context = SimpleNamespace(
        add_message=lambda message, *, metadata, project_to_transport: written.append(
            (message, metadata, project_to_transport)
        )
    )
    monkeypatch.setattr(projection, "_message_context", lambda: context)
    with_images = tool_success("demo_capture", "see image", images=["one.png", "two.png"])
    with_images.tool_call_id = "call-1"
    failed = tool_error("demo_capture", "boom", "call-2")
    failed.images = ("ignored.png",)
    plain = tool_success("read_file", "text only")

    projection.write_tool_images(ToolBatch(observations=[with_images, failed, plain]))

    [(message, metadata, projected)] = written
    assert message["role"] == "user"
    assert metadata.kind == "tool_image" and metadata.tool_call_id == "call-1"
    assert projected is False
    assert ToolImageBody in MODEL_INPUT_BODIES


def test_tool_batch_keeps_images_through_persistence() -> None:
    """执行状态整体落库：观察的 images 必须能随 ToolBatch 往返。"""

    observation = tool_success("demo_capture", "see image", images=["one.png"])
    restored = ToolBatch.model_validate_json(
        ToolBatch(observations=[observation]).model_dump_json()
    )
    assert restored.observations[0].images == ("one.png",)


def test_images_beyond_one_request_are_withheld_across_the_batch(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """上限按整批算：单个工具看不到同批其他调用带的图，所以由 observe 统一扣下超出的。"""

    service = _service(tmp_path)
    saved = [service.save_image(7, _png((index, 0, 0)), f"{index}.png") for index in range(3)]
    monkeypatch.setattr(projection, "AttachmentService", lambda: service)
    monkeypatch.setattr(projection, "_message_context", lambda: SimpleNamespace(workspace_id=7))
    monkeypatch.setattr(
        projection.Constant.Attachment,
        "REQUEST_TOTAL_MAX_BYTES",
        saved[0].descriptor.byte_size + saved[1].descriptor.byte_size,
    )
    first = tool_success("read_file", "image a", images=[saved[0].path])
    second = tool_success("browser_screenshot", "page", images=[saved[1].path, saved[2].path])
    failed = tool_error("read_file", "boom", "call-3")
    batch = ToolBatch(observations=[first, second, failed])

    projection.withhold_excess_images(batch)

    assert first.images == (saved[0].path,) and first.content == "image a"
    assert second.images == (saved[1].path,)
    assert second.content.startswith("page\n[1 image(s) returned by this tool are not shown")

    monkeypatch.setattr(projection.Constant.Attachment, "MAX_IMAGES_PER_REQUEST", 1)
    projection.withhold_excess_images(batch)
    assert first.images == (saved[0].path,) and second.images == ()
