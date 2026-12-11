"""工作区文件浏览接口（``/workspaces/{id}/files/*``）：路径相对工作区根，只读。

每个接口只按参数构造 ``WorkspaceLocation`` 再交给 ``FileBrowserService``（与本机文件接口同一套用例）；
隐藏设置是系统级的，接口见 ``app.api.file_browser.visibility``。错误码见 ``app.api.file_browser.errors``。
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
from app.api.schemas.request.SearchRequest import SearchRequest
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
from app.service.file_browser.location.workspace_location import WorkspaceLocation

Files = Annotated[FileBrowserService, Depends(get_file_browser_service)]


@app.get("/workspaces/{workspace_id}/files/directory")
async def directory(
    workspace_id: int,
    request: Request,
    files: Files,
    path: str = "",
    cursor: str | None = None,
    limit: int = Query(500, ge=1, le=2000),
) -> DirectoryResponse:
    location = WorkspaceLocation(workspace_id, path)
    return DirectoryResponse.from_domain(
        await run_cancellable_read(
            request, lambda cancelled: files.directory(location, cursor, limit, cancelled)
        )
    )


@app.get("/workspaces/{workspace_id}/files/entry")
async def entry(workspace_id: int, request: Request, files: Files, path: str) -> FileEntryResponse:
    """路径此刻是目录、文件还是读不了（只看元数据、不读内容）；不存在 404 ``FILE_NOT_FOUND``。"""
    location = WorkspaceLocation(workspace_id, path)
    return FileEntryResponse.from_domain(await run_read(lambda: files.entry(location)))


@app.get("/workspaces/{workspace_id}/files/info")
async def info(workspace_id: int, request: Request, files: Files, path: str) -> FileInfoResponse:
    location = WorkspaceLocation(workspace_id, path)
    return FileInfoResponse.from_domain(await run_read(lambda: files.info(location)))


@app.get("/workspaces/{workspace_id}/files/text")
async def text(
    workspace_id: int,
    request: Request,
    files: Files,
    path: str,
    offset: int = Query(0, ge=0),
    version: str | None = None,
    tail: bool = False,
    before: int | None = Query(None, ge=0),
) -> TextResponse:
    location = WorkspaceLocation(workspace_id, path)
    return TextResponse.from_domain(
        await run_cancellable_read(
            request,
            lambda cancelled: files.text(
                location, offset, version, tail, before, cancelled
            ),
        )
    )


@app.get("/workspaces/{workspace_id}/files/resource", response_model=None)
async def resource(
    workspace_id: int,
    request: Request,
    files: Files,
    path: str,
    version: str,
    preview: ImagePreview | None = None,
) -> Response:
    """规则见 ``FileResourceResponse.for_request``。"""
    location = WorkspaceLocation(workspace_id, path)
    metadata = await run_read(lambda: files.info(location))
    resolved = await run_read(lambda: files.path(location))
    return FileResourceResponse.for_request(resolved, metadata, version, preview)


@app.post("/workspaces/{workspace_id}/files/search")
async def search(
    workspace_id: int, payload: SearchRequest, request: Request, files: Files
) -> StreamingResponse:
    """在整个工作区里按文件名搜索（NDJSON，形状见 ``file_search_pages``）；条目路径相对工作区根。"""
    cancelled = threading.Event()
    location = WorkspaceLocation(workspace_id)
    pages = await run_read(
        lambda: files.search_pages(
            location, payload.query, payload.include_directories, payload.offset, 1000, cancelled
        ),
    )
    return search_response(request, pages, cancelled, name_search_error)


@app.post("/workspaces/{workspace_id}/files/watch")
async def watch(workspace_id: int, payload: WatchRequest) -> StreamingResponse:
    """推送登记路径的变化（事件形状见 ``watch_response``）；工作区不存在时 404。"""
    watched = await run_read(
        lambda: WatchedPaths.for_location(WorkspaceLocation(workspace_id), payload.paths)
    )
    return watch_response(watched)


@app.post("/workspaces/{workspace_id}/files/find-text")
async def find_text(
    workspace_id: int, payload: TextSearchRequest, request: Request, files: Files
) -> StreamingResponse:
    cancelled = threading.Event()
    location = WorkspaceLocation(workspace_id, payload.path)
    pages = await run_read(
        lambda: files.find_text_pages(
            location,
            payload.query,
            payload.version,
            payload.offset,
            500,
            cancelled,
        ),
    )
    return search_response(request, pages, cancelled, text_search_error)
