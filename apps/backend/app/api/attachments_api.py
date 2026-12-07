"""系统级图片附件 HTTP 接口：上传与按 asset id 取视图内容，与工作区、会话无关。"""

from fastapi import File, UploadFile
from fastapi.responses import FileResponse

from app.app import app
from app.service.attachment.attachment_service import AttachmentDescriptor, AttachmentService


@app.post("/attachments")
def upload_attachment(file: UploadFile = File(...)) -> dict[str, object]:
    """上传并规范化一张图片（JPEG/PNG/GIF/WebP，其余位图转码）；相同内容由 SHA-256 自动复用。"""
    descriptor: AttachmentDescriptor = AttachmentService().upload(file)
    return {
        "id": descriptor.asset_id,
        "name": descriptor.name,
        "contentType": descriptor.content_type,
        "byteSize": descriptor.byte_size,
        "width": descriptor.width,
        "height": descriptor.height,
        "locator": descriptor.locator,
        "status": descriptor.status,
    }


@app.get(
    "/attachments/{asset_id}/content",
    response_class=FileResponse,
    responses={
        200: {
            "content": {
                "image/jpeg": {"schema": {"type": "string", "format": "binary"}},
                "image/png": {"schema": {"type": "string", "format": "binary"}},
                "image/gif": {"schema": {"type": "string", "format": "binary"}},
                "image/webp": {"schema": {"type": "string", "format": "binary"}},
            }
        }
    },
)
def get_attachment_content(asset_id: str) -> FileResponse:
    path, content_type = AttachmentService().resolve_content(asset_id)
    # 附件按原件与视图的配对内容寻址、发布后不再改写：浏览器可以一直缓存。端口随后端实例
    # 变化，缓存键随之隔离，不会跨实例串用。
    return FileResponse(
        path,
        media_type=content_type,
        headers={"Cache-Control": "private, max-age=31536000, immutable"},
    )
