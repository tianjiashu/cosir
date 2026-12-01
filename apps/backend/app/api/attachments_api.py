"""workspace 本地附件 HTTP 接口。"""

from fastapi import File, HTTPException, UploadFile
from fastapi.responses import FileResponse

from app.api.error_response import api_error
from app.app import app
from app.service.attachment.attachment_service import AttachmentDescriptor, AttachmentService
from app.service.attachment.image_normalizer import ImageNormalizationError


def _raise_attachment_error(error: ImageNormalizationError) -> None:
    status = (
        404
        if error.code == "ATTACHMENT_NOT_FOUND"
        else 409
        if error.code == "ATTACHMENT_NOT_OWNED"
        else 503
        if error.code == "ATTACHMENT_STORAGE_UNAVAILABLE"
        else 400
    )
    raise api_error(status, error.code, error.message)


@app.post("/workspaces/{workspace_id}/attachments")
async def upload_attachment(
    workspace_id: int,
    file: UploadFile = File(...),
) -> dict[str, object]:
    """上传并规范化一张 workspace 级 JPEG/PNG 图片；相同内容由 SHA-256 自动复用。"""
    try:
        descriptor:AttachmentDescriptor = await AttachmentService().upload(workspace_id, file)
    except ImageNormalizationError as exc:
        _raise_attachment_error(exc)
    except KeyError as exc:
        raise HTTPException(status_code=404, detail="workspace not found") from exc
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
            }
        }
    },
)
async def get_attachment_content(workspace_id: int, asset_id: str) -> FileResponse:
    try:
        path, content_type = AttachmentService().resolve_content(workspace_id, asset_id)
    except ImageNormalizationError as exc:
        _raise_attachment_error(exc)
    except KeyError as exc:
        raise HTTPException(status_code=404, detail="workspace not found") from exc
    # 附件按内容寻址（asset id 是内容的 sha256）、发布后不再改写：浏览器可以一直缓存。端口随后端实例
    # 变化，缓存键随之隔离，不会跨实例串用。
    return FileResponse(
        path,
        media_type=content_type,
        headers={"Cache-Control": "private, max-age=31536000, immutable"},
    )
