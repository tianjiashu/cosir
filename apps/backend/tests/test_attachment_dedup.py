"""系统级附件库：按视图 SHA-256 去重发布、只在视图与原始字节不同时存原件，用户输入解析出原图路径与原尺寸。"""

from __future__ import annotations

import hashlib
from io import BytesIO
from pathlib import Path

import pytest
from PIL import Image
from starlette.datastructures import UploadFile

from app.common.config.constant import Constant
from app.common.path.system_cosir import system_attachments_dir
from app.service.attachment.attachment_service import AttachmentService
from app.service.attachment.image_normalizer import ImageNormalizationError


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


def test_upload_uses_sha256_as_asset_id_and_deduplicates_bytes() -> None:
    service = AttachmentService()

    first = service.upload(_upload())
    second = service.upload(_upload(name="renamed.png"))

    [view] = _library().glob("*.png")
    assert first.asset_id == second.asset_id == hashlib.sha256(view.read_bytes()).hexdigest()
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


# 目的：入库缩小的图片原件留在 originals/ 下、以视图 id 命名，用户输入拿到的是原图路径与原尺寸；
# 潜在缺陷：原始字节随临时文件一起删掉，Agent 只能看缩图。
def test_downscaled_upload_keeps_the_original_under_the_view_id() -> None:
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
