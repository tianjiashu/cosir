"""read_file 读图片：按内容判定类型、图片按上传规则发布并经工具图片通道交给模型、读过即登记已读、
``region`` 在原图上裁一块看全分辨率。"""

from __future__ import annotations

import os
from pathlib import Path

import pytest
from PIL import Image

from app.common.path.system_cosir import system_attachments_dir
from app.core.agents.define_agents import main_agent
from app.core.tool.schemas import TOOL_READ_FILE, ToolExecutionContext
from app.core.tool.schemas.tool_names import ALL_TOOL_NAMES
from app.service.attachment.attachment_service import AttachmentService
from app.service.attachment.image_normalizer import ImageNormalizationError
from app.tools.file_system.facts.file_version import FileVersion
from app.tools.file_system.knowledge import FileKnowledge
from app.tools.tool_handler.file.read_file import ReadFileTool
from tests.builtin_agent_fixtures import builtin_child_profile


def _png(
    path: Path, size: tuple[int, int] = (16, 10), color: tuple[int, int, int] = (10, 120, 200)
) -> Path:
    path.parent.mkdir(parents=True, exist_ok=True)
    Image.new("RGB", size, color).save(path, format="PNG")
    return path


@pytest.fixture
def workspace(tmp_path: Path) -> Path:
    root = tmp_path / "ws"
    root.mkdir()
    return root


def _context(root: Path) -> ToolExecutionContext:
    return ToolExecutionContext(
        session_id=7, workspace_id=1, workspace_root=root, step_id="s", run_id=1, turn=1, tool_call_id="c1"
    )


def test_image_is_published_and_handed_to_the_model(workspace: Path) -> None:
    _png(workspace / "docs" / "a.png")

    observation = ReadFileTool().execute("docs/a.png", _context(workspace), offset=3, limit=7)

    assert observation.status == "success"
    assert observation.content == "image, 16x10; it follows this result."
    [image] = observation.images
    assert (system_attachments_dir() / image).is_file()
    assert not (workspace / ".cosir").exists()
    display = observation.display_data
    assert display == {
        "kind": "image-read",
        "path": "docs/a.png",
        "asset_id": Path(image).stem,
        "width": 16,
        "height": 10,
        "region": None,
    }


# 目的：region 在原图（不是缩图）上裁，裁出的一块按原分辨率给模型；潜在缺陷：在缩图上裁、细节仍然看不清。
def test_region_shows_one_part_of_the_original_at_full_resolution(workspace: Path) -> None:
    from app.common.config.constant import Constant

    side = Constant.Attachment.MAX_IMAGE_SIDE_PX
    source = workspace / "big.png"
    image = Image.new("RGB", (side * 2, side), (255, 255, 255))
    image.paste((255, 0, 0), (side + 100, 50, side + 300, 150))
    image.save(source, format="PNG")
    region = {"x": side + 100, "y": 50, "width": 200, "height": 100}

    observation = ReadFileTool().execute("big.png", _context(workspace), region=region)

    assert observation.status == "success"
    assert observation.content == (
        f"image region x={side + 100} y=50 200x100 of the {side * 2}x{side} image, shown at 200x100; "
        "it follows this result."
    )
    assert observation.display_data["region"] == region
    [name] = observation.images
    with Image.open(system_attachments_dir() / name) as shown:
        assert shown.size == (200, 100)
        assert shown.convert("RGB").getpixel((100, 50)) == (255, 0, 0)
    # 只看了一块，不算读过全文。
    assert observation.facts is None


# 目的：坐标是转正后的原图像素，与用户消息报的原尺寸一致；潜在缺陷：在没转正的像素上裁，取到别处。
def test_region_uses_upright_coordinates(workspace: Path) -> None:
    exif = Image.Exif()
    exif[274] = 6  # 顺时针转 90°：文件里 40x20，转正后 20x40
    Image.new("RGB", (40, 20), (0, 0, 0)).save(workspace / "photo.jpg", format="JPEG", exif=exif)

    read = ReadFileTool()
    inside = read.execute("photo.jpg", _context(workspace), region={"x": 0, "y": 30, "width": 20, "height": 10})
    outside = read.execute("photo.jpg", _context(workspace), region={"x": 0, "y": 0, "width": 40, "height": 10})

    assert inside.status == "success" and "of the 20x40 image" in inside.content
    assert outside.status == "error"
    assert "outside the image, which is 20x40" in outside.content
    assert not outside.images


def test_region_is_ignored_for_text(workspace: Path) -> None:
    (workspace / "a.txt").write_text("alpha\n", encoding="utf-8")

    observation = ReadFileTool().execute("a.txt", _context(workspace), region={"x": 0, "y": 0, "width": 1, "height": 1})

    assert observation.status == "success" and observation.display_data["kind"] == "read-file-meta"



def test_downscaled_image_reports_its_original_size(workspace: Path) -> None:
    """模型看到的是缩小后的图；原尺寸不说，问到分辨率时它会拿缩小后的作答。"""
    from app.common.config.constant import Constant

    side = Constant.Attachment.MAX_IMAGE_SIDE_PX
    _png(workspace / "big.png", size=(side * 2, side))

    observation = ReadFileTool().execute("big.png", _context(workspace))

    assert observation.content == f"image, {side}x{side // 2} (from {side * 2}x{side}); it follows this result."

def test_type_follows_content_not_the_file_name(workspace: Path, tmp_path: Path) -> None:
    # 图片叫 .txt 仍是图片；工作区外的绝对路径可以读。
    disguised = _png(tmp_path / "outside" / "shot.txt")
    # 文本叫 .png 仍是文本。
    (workspace / "notes.png").write_text("alpha\nbeta\n", encoding="utf-8")

    image = ReadFileTool().execute(str(disguised), _context(workspace))
    text = ReadFileTool().execute("notes.png", _context(workspace))

    assert image.display_data["kind"] == "image-read" and len(image.images) == 1
    assert text.display_data["kind"] == "read-file-meta" and not text.images
    assert text.content == "[lines 1-2 of 2]\n1→alpha\n2→beta\n[end of file]"


def test_gif_and_bitmap_images_are_converted_and_read(workspace: Path) -> None:
    Image.new("RGB", (4, 4), (10, 120, 200)).save(workspace / "pic.gif", format="GIF")
    Image.new("RGB", (5, 3), (10, 120, 200)).save(workspace / "pic.bmp", format="BMP")

    gif = ReadFileTool().execute("pic.gif", _context(workspace))
    bmp = ReadFileTool().execute("pic.bmp", _context(workspace))

    # 协议格式原样入库并以原格式发给模型。
    assert gif.status == "success" and gif.content == "image, 4x4; it follows this result."
    assert Path(gif.images[0]).suffix == ".gif"
    # 协议外的位图在规范化时转码，模型拿到的不是原始 BMP。
    assert bmp.status == "success" and bmp.content == "image, 5x3; it follows this result."
    assert Path(bmp.images[0]).suffix in {".jpeg", ".png"}


def test_damaged_images_say_so(workspace: Path) -> None:
    # 文件头完好、像素数据残缺：认得出是图片，规范化时才失败。
    noise = Image.frombytes("RGB", (64, 64), os.urandom(64 * 64 * 3))
    noise.save(workspace / "ok.png", format="PNG")
    whole = (workspace / "ok.png").read_bytes()
    (workspace / "broken.png").write_bytes(whole[: len(whole) // 2])

    broken = ReadFileTool().execute("broken.png", _context(workspace))

    assert broken.status == "error" and broken.display_data is None
    assert "Binary file" not in broken.content
    assert not broken.images


def test_missing_file_and_directory_are_reported_before_type_detection(workspace: Path) -> None:
    (workspace / "folder").mkdir()

    missing = ReadFileTool().execute("missing.png", _context(workspace))
    folder = ReadFileTool().execute("folder", _context(workspace))

    assert missing.display_data is None
    assert "no such file" in missing.content
    assert folder.display_data is None
    assert "use find_files" in folder.content


def test_reading_an_image_counts_as_having_read_the_whole_file(workspace: Path) -> None:
    source = _png(workspace / "a.png")
    version = FileVersion.of(source)

    observation = ReadFileTool().execute("a.png", _context(workspace))

    assert observation.facts is not None
    knowledge = FileKnowledge.from_facts([observation.facts])
    assert version is not None and knowledge.has_read_whole(version)
    # 之后图片被别的进程改掉：已读的是旧版本，变更通知据此生成。
    _png(source, size=(40, 20))
    assert [path for path, _ in knowledge.stale()] == [str(source)]


def test_import_is_idempotent_and_leaves_the_source_untouched(tmp_path: Path) -> None:
    source = _png(tmp_path / "src.png", size=(5000, 100))
    before = source.read_bytes()
    service = AttachmentService()

    first = service.import_image(source)
    again = service.import_image(source)
    # 缩图被当作新的原件导入；它与最初的大图不是同一份原件。
    republished = service.import_image(system_attachments_dir() / first.name)

    assert first == again
    assert republished.descriptor.asset_id != first.descriptor.asset_id
    assert service.import_image(system_attachments_dir() / first.name) == republished
    # 被读的文件本身就是原图：不另存原件。
    assert first.source == source
    assert list((system_attachments_dir() / "originals").iterdir()) == []
    assert source.read_bytes() == before
    assert not list(system_attachments_dir().glob(".*.part"))
    with pytest.raises(ImageNormalizationError) as missing:
        service.import_image(tmp_path / "nope.png")
    assert missing.value.code == "ATTACHMENT_NOT_FOUND"


def test_read_image_is_gone_and_read_file_is_everywhere() -> None:
    assert "read_image" not in ALL_TOOL_NAMES
    for profile in (
        main_agent(),
        builtin_child_profile("general-purpose"),
        builtin_child_profile("Explore"),
    ):
        assert TOOL_READ_FILE in profile.allowed_tools
        assert "read_image" not in profile.allowed_tools
