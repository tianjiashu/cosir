"""read_file 读图片：按内容判定类型、图片按上传规则发布并经工具图片通道交给模型、读过即登记已读。"""

from __future__ import annotations

import os
from pathlib import Path
from types import SimpleNamespace

import pytest
from PIL import Image

import app.tools.tool_handler.file.reader.read_file_image as read_file_image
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


def _attachments(root: Path) -> AttachmentService:
    service = AttachmentService.__new__(AttachmentService)
    service._workspaces = SimpleNamespace(
        get_workspace=lambda _workspace_id: SimpleNamespace(root_path=str(root))
    )
    return service


@pytest.fixture
def workspace(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> Path:
    root = tmp_path / "ws"
    root.mkdir()
    service = _attachments(root)
    monkeypatch.setattr(read_file_image, "AttachmentService", lambda: service)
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
    assert image.startswith(".cosir/Attachment/") and (workspace / image).is_file()
    display = observation.display_data
    assert display == {
        "kind": "image-read",
        "path": "docs/a.png",
        "asset_id": Path(image).stem,
        "width": 16,
        "height": 10,
    }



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
    assert text.content == "[lines 1-2 of 2]\n1| alpha\n2| beta\n[end of file]"


def test_gif_and_bitmap_images_are_converted_and_read(workspace: Path) -> None:
    Image.new("RGB", (4, 4), (10, 120, 200)).save(workspace / "pic.gif", format="GIF")
    Image.new("RGB", (5, 3), (10, 120, 200)).save(workspace / "pic.bmp", format="BMP")

    gif = ReadFileTool().execute("pic.gif", _context(workspace))
    bmp = ReadFileTool().execute("pic.bmp", _context(workspace))

    # 协议格式原样入库并以原格式发给模型。
    assert gif.status == "success" and gif.content == "image, 4x4; it follows this result."
    assert Path(workspace / gif.images[0]).suffix == ".gif"
    # 协议外的位图在规范化时转码，模型拿到的不是原始 BMP。
    assert bmp.status == "success" and bmp.content == "image, 5x3; it follows this result."
    assert Path(workspace / bmp.images[0]).suffix in {".jpeg", ".png"}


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
    root = tmp_path / "ws"
    root.mkdir()
    source = _png(tmp_path / "src.png")
    before = source.read_bytes()
    service = _attachments(root)

    first = service.import_image(1, source)
    again = service.import_image(1, source)
    # 导入已发布的附件本身也得到同一个 asset。
    republished = service.import_image(1, root / first.path)

    assert first == again
    assert republished.descriptor.asset_id == first.descriptor.asset_id
    assert source.read_bytes() == before
    assert not list((root / ".cosir" / "Attachment").glob(".*.part"))
    with pytest.raises(ImageNormalizationError) as missing:
        service.import_image(1, tmp_path / "nope.png")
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
