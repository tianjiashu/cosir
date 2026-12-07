"""把 MCP 调用结果里的图片存进附件库，交给工具图片通道。

存图与格式、尺寸规则只归附件服务（``AttachmentService.save_image``，与用户上传同一套）；这里只决定
一次调用最多交出多少：张数与总字节沿用一次输入的上限（``Constant.Attachment``）。某张存不进去或
超出上限时只略过它、写一句说明，不让整次调用失败——服务端已经执行过了，丢掉其余结果没有意义。
入库按最长边上限缩小了的也写一句原尺寸、缩后尺寸与原图路径：cosir 不知道服务端的图上坐标怎么用，只告知事实，
要看细节由模型按原图自己裁。
"""

from __future__ import annotations

from dataclasses import dataclass, field

from app.common.config.constant import Constant
from app.common.config.logging.logger import log
from app.service.attachment.attachment_service import AttachmentService
from app.service.attachment.image_normalizer import ImageNormalizationError
from app.tools.mcp.call_result import MCPImage

_MB = 1024 * 1024


@dataclass
class StoredResultImages:
    """存好的图片（给模型的视图文件名、给卡片的 asset id）与略过时给模型的说明。"""

    names: list[str] = field(default_factory=list)
    asset_ids: list[str] = field(default_factory=list)
    notes: list[str] = field(default_factory=list)

    @classmethod
    def store(
        cls, images: tuple[MCPImage, ...], *, name: str, log_data: dict
    ) -> StoredResultImages:
        """逐张存图；没有图片时不构造附件服务（它要查工作区记录）。同步阻塞 IO，只在工具线程调用。"""

        stored = cls()
        if not images:
            return stored
        attachments = AttachmentService()
        limits = Constant.Attachment
        total_bytes = 0
        for index, image in enumerate(images, start=1):
            label = f"image {index} ({image.mime_type})"
            if len(stored.names) >= limits.MAX_IMAGES_PER_INPUT:
                stored.notes.append(
                    f"[{label} omitted: at most {limits.MAX_IMAGES_PER_INPUT} images per call]"
                )
                continue
            try:
                saved = attachments.save_image(image.data, f"{name}-{index}")
            except ImageNormalizationError as exc:
                log.info(
                    "mcp_tool_image_rejected",
                    extra={
                        "msg": "MCP 工具返回的一张图片未能存为附件，已略过",
                        "data": {**log_data, "mime_type": image.mime_type, "code": exc.code},
                    },
                )
                stored.notes.append(f"[{label} omitted: it could not be stored ({exc.code})]")
                continue
            if total_bytes + saved.descriptor.byte_size > limits.INPUT_TOTAL_MAX_BYTES:
                stored.notes.append(
                    f"[{label} omitted: the images in one call must fit in "
                    f"{limits.INPUT_TOTAL_MAX_BYTES // _MB} MB in total]"
                )
                continue
            total_bytes += saved.descriptor.byte_size
            if saved.downscaled_from is not None:
                width, height = saved.downscaled_from
                stored.notes.append(
                    f"[{label} downscaled from {width}×{height} to "
                    f"{saved.descriptor.width}×{saved.descriptor.height}; original: {saved.source}]"
                )
            stored.names.append(saved.name)
            stored.asset_ids.append(saved.descriptor.asset_id)
        return stored
