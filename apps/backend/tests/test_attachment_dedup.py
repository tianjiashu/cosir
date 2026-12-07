"""系统级附件库：按原件与视图配对去重，原件内容、尺寸和历史引用不因其他上传而改变。"""

from __future__ import annotations

from concurrent.futures import ThreadPoolExecutor
from io import BytesIO
from pathlib import Path

import pytest
from PIL import Image
from starlette.datastructures import UploadFile

from app.assistant_transport.request.session_command_request import SendMessageRequest
from app.common.config.constant import Constant
from app.common.path.system_cosir import system_attachments_dir
from app.service.attachment.attachment_service import AttachmentService
from app.service.attachment.image_normalizer import ImageCrop, ImageNormalizationError


def _upload(size: tuple[int, int] = (4, 3), *, fmt: str = "PNG", name: str = "image.png", exif=None) -> UploadFile:
    stream = BytesIO()
    image = Image.new("RGB", size, (20, 40, 60))
    if exif is None:
        image.save(stream, format=fmt)
    else:
        image.save(stream, format=fmt, exif=exif)
    stream.seek(0)
    return UploadFile(file=stream, filename=name, headers=None)


def _library() -> Path:
    return system_attachments_dir()


def _originals() -> list[Path]:
    return sorted((_library() / "originals").iterdir())


def test_upload_deduplicates_the_same_original_and_view() -> None:
    service = AttachmentService()

    first = service.upload(_upload())
    second = service.upload(_upload(name="renamed.png"))

    [view] = _library().glob("*.png")
    assert first.asset_id == second.asset_id
    assert view.name == f"{first.asset_id}.png"
    assert first.locator == f"cosir-attachment://{first.asset_id}"
    assert not list(_library().glob(".*.part"))


# 目的：视图与原始字节相同（不缩、不转正、不转码）时不存第二份，原图就是视图本身。
def test_unchanged_upload_keeps_no_separate_original() -> None:
    service = AttachmentService()

    uploaded = service.upload(_upload())
    [image] = service.resolve_input_images([uploaded.asset_id])

    assert _originals() == []
    assert image.name == f"{uploaded.asset_id}.png"
    assert image.source == str(_library() / image.name)
    assert (image.width, image.height) == (4, 3)


# 目的：入库缩小的图片原件留在 originals/ 下、以配对资源 id 命名，用户输入拿到的是原图路径与原尺寸；
# 潜在缺陷：原始字节随临时文件一起删掉，Agent 只能看缩图。
def test_downscaled_upload_keeps_the_original_under_the_asset_id() -> None:
    service = AttachmentService()

    uploaded = service.upload(_upload((10_000, 5_000), fmt="JPEG", name="large.jpg"))

    assert (uploaded.width, uploaded.height) == (
        Constant.Attachment.MAX_IMAGE_SIDE_PX,
        Constant.Attachment.MAX_IMAGE_SIDE_PX // 2,
    )
    assert (_library() / f"{uploaded.asset_id}.jpeg").is_file()
    original = _library() / "originals" / f"{uploaded.asset_id}.jpeg"
    assert _originals() == [original]
    with Image.open(original) as kept:
        assert kept.size == (10_000, 5_000)
    [image] = service.resolve_input_images([uploaded.asset_id])
    assert (image.source, image.width, image.height) == (str(original), 10_000, 5_000)
    assert not list(_library().glob(".*.part"))


# 目的：原尺寸是转正后的尺寸，与裁剪坐标同一个坐标系；潜在缺陷：报了文件头里没转正的宽高。
def test_rotated_upload_reports_the_upright_original_size() -> None:
    exif = Image.Exif()
    exif[274] = 6  # 顺时针转 90°：转正后宽高互换
    service = AttachmentService()

    uploaded = service.upload(_upload((40, 30), fmt="JPEG", name="photo.jpg", exif=exif))
    [image] = service.resolve_input_images([uploaded.asset_id])

    assert (uploaded.width, uploaded.height) == (30, 40)
    assert image.source.startswith(str(_library() / "originals"))
    assert (image.width, image.height) == (30, 40)


def test_upload_keeps_gif_and_webp_inputs() -> None:
    service = AttachmentService()
    for image_format, suffix, media_type in (
        ("GIF", ".gif", "image/gif"),
        ("WEBP", ".webp", "image/webp"),
    ):
        uploaded = service.upload(_upload(fmt=image_format, name=f"image{suffix}"))

        # 协议格式原样保存，存储扩展名与 content-type 都跟着源格式走。
        assert uploaded.content_type == media_type
        assert (_library() / f"{uploaded.asset_id}{suffix}").is_file()


def test_upload_rejects_non_image_bytes() -> None:
    upload = UploadFile(file=BytesIO(b"not an image"), filename="notes.txt", headers=None)

    with pytest.raises(ImageNormalizationError) as error:
        AttachmentService().upload(upload)

    assert error.value.code == "ATTACHMENT_IMAGE_INVALID"
    assert _originals() == []


def test_resolve_for_model_accepts_only_published_view_names() -> None:
    service = AttachmentService()
    uploaded = service.upload(_upload())

    assert service.resolve_for_model(f"{uploaded.asset_id}.png").content_type == "image/png"
    for bad in (f"{uploaded.asset_id}.jpeg", "../x.png", f"originals/{uploaded.asset_id}.png", "a" * 64 + ".png"):
        with pytest.raises(ImageNormalizationError) as error:
            service.resolve_for_model(bad)
        assert error.value.code == "ATTACHMENT_NOT_FOUND"


# 目的：库目录被换成链接时拒绝读写，而不是跟着链接写到别处。
def test_library_directory_that_is_a_link_is_unavailable(tmp_path: Path) -> None:
    elsewhere = tmp_path / "elsewhere"
    elsewhere.mkdir()
    _library().parent.mkdir(parents=True, exist_ok=True)
    _library().symlink_to(elsewhere, target_is_directory=True)

    with pytest.raises(ImageNormalizationError) as error:
        AttachmentService().upload(_upload())

    assert error.value.code == "ATTACHMENT_STORAGE_UNAVAILABLE"
    assert list(elsewhere.iterdir()) == []


@pytest.mark.parametrize("entry", ["upload", "memory"])
@pytest.mark.parametrize(
    "sizes",
    [((3000, 1500), (6000, 3000)), ((2576, 1288), (6000, 3000)), ((6000, 3000), (2576, 1288))],
)
def test_equal_views_preserve_distinct_originals_and_existing_references(entry, sizes):
    """视图相同也不能合并原件；先后的上传不能改变已有 ID 的解析，发送两图不能被去重成一图。"""
    service = AttachmentService()
    descriptors, raw_images, before = [], [], []
    for size in sizes:
        file = _upload(size)
        raw = file.file.read()
        raw_images.append(raw)
        if entry == "upload":
            file.file.seek(0)
            descriptor = service.upload(file)
        else:
            file.file.close()
            descriptor = service.save_image(raw, "image.png").descriptor
        descriptors.append(descriptor)
        before.append(service.resolve_input_images([descriptor.asset_id])[0])
    views = [service.resolve_content(item.asset_id)[0].read_bytes() for item in descriptors]
    assert views[0] == views[1]
    assert descriptors[0].asset_id != descriptors[1].asset_id
    resolved = service.resolve_input_images([item.asset_id for item in descriptors])
    assert resolved == before
    for image, raw, size in zip(resolved, raw_images, sizes, strict=True):
        assert Path(image.source).read_bytes() == raw
        assert (image.width, image.height) == size
    request = SendMessageRequest(
        message={
            "role": "user",
            "parts": [{"type": "image", "image": item.locator} for item in descriptors],
        },
        modelConfigId="test",
        clientMessageId="distinct-originals",
    )
    assert len(request.to_run_command().image_asset_ids) == 2
    large = resolved[sizes.index((6000, 3000))]
    crop = service.import_image(Path(large.source), ImageCrop(4000, 1000, 500, 500))
    assert (crop.descriptor.width, crop.descriptor.height) == (500, 500)


def test_same_first_frame_preserves_each_animated_original():
    """动图取首帧是多对一转换，模型视图相同不能抹掉原件的后续帧。"""
    service = AttachmentService()
    saved, originals = [], []
    for color in ("red", "green"):
        stream = BytesIO()
        first = Image.new("RGB", (16, 8), (20, 40, 60))
        first.save(
            stream,
            format="GIF",
            save_all=True,
            append_images=[Image.new("RGB", first.size, color)],
            duration=100,
        )
        originals.append(stream.getvalue())
        saved.append(service.save_image(stream.getvalue(), "animation.gif"))
    assert (
        service.resolve_content(saved[0].descriptor.asset_id)[0].read_bytes()
        == service.resolve_content(saved[1].descriptor.asset_id)[0].read_bytes()
    )
    assert saved[0].descriptor.asset_id != saved[1].descriptor.asset_id
    assert [image.source.read_bytes() for image in saved] == originals


def test_concurrent_publication_reuses_only_the_same_pair():
    """相同配对并发发布只落一份；既有硬链接发布协议继续幂等。"""
    file = _upload((3000, 1500))
    raw = file.file.read()
    file.file.close()
    service = AttachmentService()
    with ThreadPoolExecutor(max_workers=4) as pool:
        saved = list(pool.map(lambda _: service.save_image(raw, "image.png"), range(4)))
    assert len({image.descriptor.asset_id for image in saved}) == 1
    assert len(list(_library().glob("*.png"))) == 1
    assert len(_originals()) == 1
    assert saved[0].source.read_bytes() == raw
    assert not list(_library().glob(".*.part"))


def test_import_crop_identity_depends_on_source_and_view(tmp_path):
    """同源不同裁剪视图分离，重复裁剪幂等；读取本机文件仍不另存原件。"""
    source = tmp_path / "halves.png"
    image = Image.new("RGB", (40, 20), "red")
    image.paste("green", (20, 0, 40, 20))
    image.save(source)
    service = AttachmentService()
    left = service.import_image(source, ImageCrop(0, 0, 20, 20))
    right = service.import_image(source, ImageCrop(20, 0, 20, 20))
    assert left.descriptor.asset_id != right.descriptor.asset_id
    assert service.import_image(source, ImageCrop(0, 0, 20, 20)) == left
    assert left.source == right.source == source
    assert _originals() == []


def test_lossy_transcoding_preserves_each_original_pixel():
    """同尺寸、不同像素也可能编码成相同 JPEG；尺寸不能替代原件身份。"""
    service = AttachmentService()
    descriptors = []
    for value in (128, 129):
        bitmap = Image.new("RGB", (64, 64), (128, 128, 128))
        bitmap.putpixel((10, 10), (value, value, value))
        stream = BytesIO()
        bitmap.save(stream, format="BMP")
        descriptors.append(service.save_image(stream.getvalue(), "pixel.bmp").descriptor)
    views = [service.resolve_content(item.asset_id)[0].read_bytes() for item in descriptors]
    assert views[0] == views[1]
    assert descriptors[0].asset_id != descriptors[1].asset_id
    for descriptor, value in zip(descriptors, (128, 129), strict=True):
        [resolved] = service.resolve_input_images([descriptor.asset_id])
        with Image.open(resolved.source) as original:
            assert original.getpixel((10, 10)) == (value, value, value)
