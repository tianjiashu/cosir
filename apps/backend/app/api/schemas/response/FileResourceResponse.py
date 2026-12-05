"""资源响应持有已校验句柄；PDF 的单段 Range 读取不会再次沿路径打开文件。工作区文件与本机文件共用。"""

import os
import re
from collections.abc import AsyncIterator
from pathlib import Path

import anyio
from starlette.responses import Response, StreamingResponse
from starlette.types import Receive, Scope, Send

from app.api.errors.error_body import api_error
from app.api.file_browser.errors import file_errors
from app.service.file_browser.content.file_content import version_of
from app.service.file_browser.content.file_handle import regular_file
from app.service.file_browser.content.image_preview import ImagePreview, image_preview
from app.service.file_browser.file_models import FileConflictError, FileInfo

_RESOURCE_KINDS = {"image", "svg", "pdf", "audio", "video"}
_SVG_PARSE_BUDGET = 8 * 1024 * 1024


class FileResourceResponse(Response):
    """同一响应读同一个句柄；仅支持单段 Range，多段按 HTTP 语义退回完整响应。"""

    def __init__(self, path: Path, info: FileInfo, preview: ImagePreview | None = None) -> None:
        super().__init__()
        self.path, self.info, self.preview = path, info, preview

    @classmethod
    def for_request(
        cls,
        path: Path,
        info: FileInfo,
        version: str,
        preview: ImagePreview | None,
    ) -> "FileResourceResponse":
        """按资源接口的规则核对请求后建立响应；工作区文件与本机文件同一套规则。

        地址按版本寻址（版本必填），响应可长期缓存；版本过期 409，前端重读信息后换地址。只有图片、SVG、PDF 与
        音视频走资源接口，其余类型 400。``preview`` 只用于位图（交付物的方块与大图卡），取值是固定的两种，缓存
        变体有界；对其他类型带它是调用写错，400。SVG 超过解析预算 413，前端改按源码分段阅读。
        """
        with file_errors():
            if info.version != version:
                raise FileConflictError("文件已变化，请重新加载")
            if info.kind not in _RESOURCE_KINDS:
                raise ValueError("此文件使用文本或元信息预览")
            if preview is not None and info.kind != "image":
                raise ValueError("缩略图只用于位图")
        if info.kind == "svg" and info.size > _SVG_PARSE_BUDGET:
            raise api_error(413, "SVG_TOO_LARGE", "SVG 超出图片解析预算，请切换源码分段阅读")
        return cls(path, info, preview)

    async def __call__(self, scope: Scope, receive: Receive, send: Send) -> None:
        manager = regular_file(self.path)
        with file_errors(), anyio.CancelScope(shield=True):
            source = await anyio.to_thread.run_sync(manager.__enter__)
        try:
            stat = await anyio.to_thread.run_sync(os.fstat, source.fileno())
            if version_of(stat) != self.info.version:
                raise api_error(409, "FILE_CHANGED", "文件已变化，请重新加载", retryable=True)
            # 地址带版本（资源接口要求必填），同一版本即同一内容：可长期缓存，滚动回来或重开不再下载。
            # 错误响应（409、404 等）由全局处理器另行生成，不带这组头。
            headers = {
                "Cache-Control": "private, max-age=31536000, immutable",
                "X-Content-Type-Options": "nosniff",
                "Content-Security-Policy": "default-src 'none'; style-src 'unsafe-inline'; sandbox",
                "Accept-Ranges": "bytes",
                "ETag": f'"{self.info.version}"',
            }
            if self.info.kind == "image":
                with file_errors():
                    thumbnail = await anyio.to_thread.run_sync(image_preview, source, self.preview)
                if thumbnail is not None:
                    await Response(thumbnail, media_type="image/png", headers=headers)(
                        scope, receive, send
                    )
                    return
            request_headers = dict(scope["headers"])
            start, end, status = 0, stat.st_size, 200
            range_value = request_headers.get(b"range", b"").decode("latin1")
            if_range = request_headers.get(b"if-range")
            if not if_range or if_range.decode("latin1") == headers["ETag"]:
                match = re.fullmatch(r"bytes=(\d*)-(\d*)", range_value)
                if match and any(match.groups()):
                    first, last = match.groups()
                    start = int(first) if first else max(0, end - int(last))
                    end = min(end, int(last) + 1) if first and last else end
                    if start >= end:
                        await Response(
                            status_code=416,
                            headers={**headers, "Content-Range": f"bytes */{stat.st_size}"},
                        )(scope, receive, send)
                        return
                    status = 206
                    headers["Content-Range"] = f"bytes {start}-{end - 1}/{stat.st_size}"
            headers["Content-Length"] = str(end - start)
            await anyio.to_thread.run_sync(source.seek, start)

            async def chunks() -> AsyncIterator[bytes]:
                remaining = end - start
                while remaining:
                    chunk = await anyio.to_thread.run_sync(source.read, min(256 * 1024, remaining))
                    if not chunk:
                        raise OSError("资源读取期间文件被截断")
                    remaining -= len(chunk)
                    yield chunk

            await StreamingResponse(
                chunks(), status_code=status, media_type=self.info.mime, headers=headers
            )(scope, receive, send)
        finally:
            with anyio.CancelScope(shield=True):
                await anyio.to_thread.run_sync(manager.__exit__, None, None, None)
