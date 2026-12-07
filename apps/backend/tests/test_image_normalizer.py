from datetime import UTC, datetime
from pathlib import Path

import pytest
from PIL import Image

from app.assistant_transport.projection.event_projection import plan_event
from app.assistant_transport.state.conversation_state_snapshot import empty_snapshot
from app.common.config.constant import Constant
from app.core.events import RunInitializedEvent
from app.models.message_context.message_metadata.user_message_metadata import (
    InputImage,
    UserInputPresentation,
)
from app.service.attachment.image_normalizer import (
    ImageNormalizationError,
    normalize_image,
)
from tests.transport_fixtures import consumed

# RunInitializedEvent 的 created_at 由领域侧从 Run 记录填入；测试给固定值。
_RUN_CREATED_AT = datetime(2026, 1, 1, tzinfo=UTC)


def test_normalize_transcodes_bitmap_outside_protocol_formats(tmp_path: Path) -> None:
    source = tmp_path / "source.bmp"
    target = tmp_path / ".normalized.part"
    Image.new("RGB", (8, 6), (20, 40, 60)).save(source, format="BMP")

    result = normalize_image(source, target)

    # BMP 不在协议格式里：无透明通道转 JPEG，模型不必先用终端自己转码。
    assert result.target_format == "jpeg"
    with Image.open(target) as output:
        assert output.format == "JPEG"
        assert output.size == (8, 6)


def test_normalize_keeps_protocol_webp_bytes(tmp_path: Path) -> None:
    source = tmp_path / "source.webp"
    target = tmp_path / ".normalized.part"
    Image.new("RGB", (4, 3), (20, 40, 60)).save(source, format="WEBP")

    result = normalize_image(source, target)

    assert result.target_format == "webp"
    assert result.content_type == "image/webp"
    assert target.read_bytes() == source.read_bytes()


def test_normalize_takes_first_frame_of_animated_gif(tmp_path: Path) -> None:
    source = tmp_path / "animated.gif"
    target = tmp_path / ".normalized.part"
    frames = [Image.new("RGB", (6, 4), (index * 120, 40, 60)).convert("P") for index in (0, 1)]
    frames[0].save(source, format="GIF", save_all=True, append_images=frames[1:], duration=100)

    result = normalize_image(source, target)

    # 动图只留首帧：Anthropic 只用首帧、OpenAI 只收非动画 GIF，模型看到的本来就只有一帧。
    assert result.target_format in {"png", "jpeg"}
    with Image.open(target) as output:
        assert getattr(output, "n_frames", 1) == 1
        assert output.size == (6, 4)


def test_normalize_resizes_image_by_longest_side(tmp_path: Path) -> None:
    source = tmp_path / "source.jpeg"
    target = tmp_path / ".normalized.part"
    Image.new("RGB", (10_000, 5_000), (20, 40, 60)).save(source, format="JPEG")

    result = normalize_image(source, target)

    assert result.target_format == "jpeg"
    assert result.width == Constant.Attachment.MAX_IMAGE_SIDE_PX
    assert result.height == Constant.Attachment.MAX_IMAGE_SIDE_PX // 2
    # 缩小前的尺寸如实交回，产出方据此告知看图的人。
    assert result.downscaled_from == (10_000, 5_000)
    with Image.open(target) as output:
        assert output.size == (result.width, result.height)


def test_normalize_scales_tall_image_proportionally_under_many_image_limit(tmp_path: Path) -> None:
    """整页长截图（会话 4 的现场：1700×6186）同比例缩到最长边上限，且低于 Anthropic 多图请求的 3000。"""

    source = tmp_path / "source.png"
    target = tmp_path / ".normalized.part"
    Image.new("RGB", (1_700, 6_186), (20, 40, 60)).save(source, format="PNG")

    result = normalize_image(source, target)

    assert (result.width, result.height) == (708, Constant.Attachment.MAX_IMAGE_SIDE_PX)
    assert max(result.width, result.height) < 3_000


def test_normalize_preserves_already_supported_png(tmp_path: Path) -> None:
    source = tmp_path / "source.png"
    target = tmp_path / ".normalized.part"
    Image.new("RGBA", (4, 3), (20, 40, 60, 120)).save(source, format="PNG")

    result = normalize_image(source, target)

    assert result.target_format == "png"
    assert target.read_bytes() == source.read_bytes()
    assert result.downscaled_from is None


def test_normalize_uses_unified_image_policy_as_format_source() -> None:
    assert {
        "jpeg",
        "png",
        "gif",
        "webp",
    } == Constant.Attachment.IMAGE_FORMATS


def test_asset_contract_derives_from_image_formats() -> None:
    """文件名正则与 content-type 表由 ``IMAGE_FORMATS`` 派生，不能再各写一份格式名单。"""

    for image_format in Constant.Attachment.IMAGE_FORMATS:
        assert Constant.Attachment.ASSET_FILE.fullmatch(f"{'a' * 64}.{image_format}")
        assert Constant.Attachment.CONTENT_TYPES[image_format] == f"image/{image_format}"


def _apply_planned(event, snapshot):
    for mutation in plan_event(event, snapshot, {}):
        mutation.apply_to(snapshot)
    return snapshot


def test_run_initialized_has_no_messages_and_input_event_projects_image() -> None:
    """Run 骨架不预置 user 消息；用户输入事件把图片 locator 原样投影为独立 user 消息。"""

    snapshot = _apply_planned(
        RunInitializedEvent(created_at=_RUN_CREATED_AT, session_id=1, run_id=1), empty_snapshot()
    )
    assert snapshot["messages"] == []

    image_part = {"type": "image", "image": "cosir-attachment://" + "1" * 64}
    presentation = UserInputPresentation(
        text="",
        images=[InputImage(name=f"{'1' * 64}.png", source="/originals/x.png", width=4, height=3)],
    )
    snapshot = _apply_planned(consumed(1, 1, 1, presentation), snapshot)
    user_message, assistant_message = snapshot["messages"]
    assert user_message["role"] == "user"
    assert user_message["parts"] == [image_part]
    assert assistant_message["role"] == "assistant"
    assert assistant_message["parts"] == []


def test_normalizer_does_not_follow_existing_target_symlink(tmp_path: Path) -> None:
    source = tmp_path / "source.bmp"
    outside = tmp_path / "outside.jpg"
    target = tmp_path / "normalized.jpeg"
    Image.new("RGB", (2, 2), "white").save(source, format="BMP")
    outside.write_bytes(b"outside")
    try:
        target.symlink_to(outside)
    except (OSError, NotImplementedError) as exc:
        pytest.skip(f"symlink unavailable: {exc}")

    with pytest.raises(ImageNormalizationError):
        normalize_image(source, target)

    assert outside.read_bytes() == b"outside"
