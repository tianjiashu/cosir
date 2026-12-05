"""本机路径阅读接口（``/local-files/*``）：右侧面板按绝对路径看工作区外的文件与文件夹；只读。

``path`` 一律是本机绝对路径（相对路径 400）。先经 ``entry`` 判断是什么，目录按层列出（用户逐层点进去，带上
本机标签的树根 ``root``，成环按它判定），名称搜索只在树根以下。每个接口只按参数构造 ``LocalLocation`` 再交给
``FileBrowserService``（与工作区文件接口同一套用例、同形响应）；隐藏设置见 ``app.api.file_browser.visibility``。
错误码见 ``app.api.file_browser.errors``。
"""

import threading
from typing import Annotated

from fastapi import Depends, Query, Request
from fastapi.responses import Response, StreamingResponse

from app.api.file_browser.blocking_reads import run_cancellable_read, run_read
from app.api.file_browser.ndjson_streams import (
    name_search_error,
    search_response,
    text_search_error,
    watch_response,
)
from app.api.schemas.request.LocalSearchRequest import LocalSearchRequest
from app.api.schemas.request.TextSearchRequest import TextSearchRequest
from app.api.schemas.request.WatchRequest import WatchRequest
from app.api.schemas.response.DirectoryResponse import DirectoryResponse
from app.api.schemas.response.FileEntryResponse import FileEntryResponse
from app.api.schemas.response.FileInfoResponse import FileInfoResponse
from app.api.schemas.response.FileResourceResponse import FileResourceResponse
from app.api.schemas.response.TextResponse import TextResponse
from app.app import app
from app.service.depends import get_file_browser_service
from app.service.file_browser import FileBrowserService, WatchedPaths
from app.service.file_browser.content.image_preview import ImagePreview
from app.service.file_browser.location.local_location import LocalLocation

Files = Annotated[FileBrowserService, Depends(get_file_browser_service)]


@app.get("/local-files/entry")
async def local_entry(request: Request, files: Files, path: str) -> FileEntryResponse:
    """路径此刻是目录、文件还是读不了；不存在 404 ``FILE_NOT_FOUND``。"""
    location = LocalLocation(path)
    return FileEntryResponse.from_domain(await run_read(lambda: files.entry(location)))


@app.get("/local-files/directory")
async def local_directory(
    request: Request,
    files: Files,
    path: str,
    root: str,
    cursor: str | None = None,
    limit: int = Query(500, ge=1, le=2000),
) -> DirectoryResponse:
    """``root`` 是本机标签此刻的树根（绝对路径），须是 ``path`` 本身或其祖先，否则 400。"""
    location = LocalLocation(path, root)
    return DirectoryResponse.from_domain(
        await run_cancellable_read(
            request, lambda cancelled: files.directory(location, cursor, limit, cancelled)
        )
    )


@app.get("/local-files/info")
async def local_info(request: Request, files: Files, path: str) -> FileInfoResponse:
    """``path`` 字段回填规范化后的请求路径（不解析链接，``/`` 分隔），即界面显示的路径。"""
    location = LocalLocation(path)
    return FileInfoResponse.from_domain(await run_read(lambda: files.info(location)))


@app.get("/local-files/text")
async def local_text(
    request: Request,
    files: Files,
    path: str,
    offset: int = Query(0, ge=0),
    encoding: str = "utf-8",
    version: str | None = None,
    tail: bool = False,
    before: int | None = Query(None, ge=0),
) -> TextResponse:
    location = LocalLocation(path)
    return TextResponse.from_domain(
        await run_cancellable_read(
            request,
            lambda cancelled: files.text(
                location, offset, encoding, version, tail, before, cancelled
            ),
        )
    )


@app.get("/local-files/resource", response_model=None)
async def local_resource(
    request: Request,
    files: Files,
    path: str,
    version: str,
    preview: ImagePreview | None = None,
) -> Response:
    """规则同工作区资源接口（``FileResourceResponse.for_request``）。"""
    location = LocalLocation(path)
    metadata = await run_read(lambda: files.info(location))
    resolved = await run_read(lambda: files.path(location))
    return FileResourceResponse.for_request(resolved, metadata, version, preview)


@app.post("/local-files/search")
async def local_search(
    payload: LocalSearchRequest, request: Request, files: Files
) -> StreamingResponse:
    """在树根 ``root`` 以下按文件名搜索（形状同工作区搜索，条目路径为绝对路径）；树根不存在 404。"""
    cancelled = threading.Event()
    location = LocalLocation(payload.root, payload.root)
    pages = await run_read(
        lambda: files.search_pages(
            location, payload.query, payload.include_directories, payload.offset, 1000, cancelled
        ),
    )
    return search_response(request, pages, cancelled, name_search_error)


@app.post("/local-files/find-text")
async def local_find_text(
    payload: TextSearchRequest, request: Request, files: Files
) -> StreamingResponse:
    cancelled = threading.Event()
    location = LocalLocation(payload.path)
    pages = await run_read(
        lambda: files.find_text_pages(
            location,
            payload.query,
            payload.encoding,
            payload.version,
            payload.offset,
            500,
            cancelled,
        ),
    )
    return search_response(request, pages, cancelled, text_search_error)


@app.post("/local-files/watch")
async def local_watch(payload: WatchRequest) -> StreamingResponse:
    """推送登记的本机绝对路径的变化（事件形状同工作区 watch）；写法非法与设备路径不盯。"""
    # 本机来源没有锚点与树根：来源位置只用来逐条 ``at`` 出登记的路径，取文件系统根作占位。
    watched = await run_read(lambda: WatchedPaths.for_location(LocalLocation("/"), payload.paths))
    return watch_response(watched)
