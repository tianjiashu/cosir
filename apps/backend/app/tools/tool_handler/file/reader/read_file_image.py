"""``read_file`` 的图片读取：认出图片文件，并把它交给工具图片通道。

图片规则（格式、方向、尺寸、大小）与存储都不在这里：文件经 ``AttachmentService.import_image`` 按上传
规则规范化并发布到工作区 ``.cosir/Attachment``，入口再经 ``tool_success(images=...)`` 交给 observe
节点写进 context——与用户上传、浏览器截图同一条路。
"""

from dataclasses import dataclass
from pathlib import Path
from typing import ClassVar

from PIL import Image, UnidentifiedImageError

from app.common.config.constant import Constant
from app.common.config.logging.logger import log
from app.service.attachment.attachment_service import AttachmentService, SavedImage
from app.service.attachment.image_normalizer import ImageNormalizationError

_MB = 1024 * 1024


@dataclass(frozen=True, slots=True)
class ImageReadFailure:
    """没读成的原因：``reason`` 给模型，``hint`` 是卡片上的受控短提示。"""

    reason: str
    hint: str


class ImageFileReader:
    """按文件内容认图片，不看扩展名：截图、下载得到的文件扩展名并不可靠。"""

    # Pillow 认得出的常见位图格式。只收这几种而不是「Pillow 能打开的都算」：PPM 之类的文本型
    # 图片格式会把以 ``P3`` 开头的普通文本认成图片。
    raster_formats: ClassVar[frozenset[str]] = frozenset(
        {"png", "jpeg", "mpo", "gif", "webp", "bmp", "tiff", "ico"}
    )
    # 附件错误码 → 给模型的原因与卡片短提示；未列出的码按「无法处理」兜底。
    failures: ClassVar[dict[str, ImageReadFailure]] = {
        "ATTACHMENT_TYPE_UNSUPPORTED": ImageReadFailure(
            "this image format is not supported: only JPEG and PNG images can be read. "
            "Convert it to PNG with a terminal command, then read the converted file",
            "格式不支持",
        ),
        "ATTACHMENT_IMAGE_INVALID": ImageReadFailure(
            "the file is a damaged or unsafe image and cannot be read", "不是有效图片"
        ),
        "ATTACHMENT_FILE_TOO_LARGE": ImageReadFailure(
            f"the image is larger than {Constant.Attachment.MAX_UPLOAD_BYTES // _MB} MB", "文件过大"
        ),
        "ATTACHMENT_STORAGE_UNAVAILABLE": ImageReadFailure(
            "the workspace attachment storage is unavailable", "存储不可用"
        ),
    }
    fallback: ClassVar[ImageReadFailure] = ImageReadFailure(
        "the image could not be processed", "无法处理"
    )

    @classmethod
    def is_image(cls, path: Path) -> bool:
        """只读文件头判断；认不出或打不开都按「不是图片」，交给文本读取给出更准确的错误。"""
        try:
            with Image.open(path) as image:
                return (image.format or "").lower() in cls.raster_formats
        except (UnidentifiedImageError, OSError, ValueError, Image.DecompressionBombError):
            return False

    @classmethod
    def read(
        cls, path: Path, *, workspace_id: int, session_id: int
    ) -> SavedImage | ImageReadFailure:
        """把图片规范化并发布为工作区附件。同步阻塞 IO，只在工具线程调用。"""
        try:
            return AttachmentService().import_image(workspace_id, path)
        except ImageNormalizationError as exc:
            log.info(
                "read_file_image_rejected",
                extra={
                    "msg": "read_file 读到的图片未通过校验",
                    "data": {"session_id": session_id, "code": exc.code},
                },
            )
            return cls.failures.get(exc.code, cls.fallback)
