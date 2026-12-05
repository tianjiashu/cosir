"""workspace 本地附件 HTTP 接口。"""

from fastapi import File, UploadFile
from fastapi.responses import FileResponse

from app.api.errors.not_found import workspace_not_found
from app.app import app
from app.service.attachment.attachment_service import AttachmentDescriptor, AttachmentService


@app.post("/workspaces/{workspace_id}/attachments")
def upload_attachment(
    workspace_id: int,
    file: UploadFile = File(...),
) -> dict[str, object]:
    """上传并规范化一张 workspace 级图片（JPEG/PNG/GIF/WebP，其余位图转码）；相同内容由 SHA-256 自动复用。"""
    with workspace_not_found():
        descriptor: AttachmentDescriptor = AttachmentService().upload(workspace_id, file)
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
    "/workspaces/{workspace_id}/attachments/{asset_id}/content",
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
def get_attachment_content(workspace_id: int, asset_id: str) -> FileResponse:
    with workspace_not_found():
        path, content_type = AttachmentService().resolve_content(workspace_id, asset_id)
    # 附件按内容寻址（asset id 是内容的 sha256）、发布后不再改写：浏览器可以一直缓存。端口随后端实例
    # 变化，缓存键随之隔离，不会跨实例串用。
    return FileResponse(
        path,
        media_type=content_type,
        headers={"Cache-Control": "private, max-age=31536000, immutable"},
    )
