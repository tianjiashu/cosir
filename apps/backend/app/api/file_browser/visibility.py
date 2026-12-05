"""文件浏览器隐藏设置接口（``/file-browser/visibility``）：系统级的一份本机绝对路径列表，与来源无关。

工作区文件与本机文件的目录列表、名称搜索都按条目的绝对路径读它；变化轮询盯着它的文件，改了即通知前端重读。
路径不合法（相对路径、文件系统根）整批 400。
"""

from typing import Annotated

from fastapi import Depends

from app.api.file_browser.blocking_reads import run_read
from app.api.schemas.request.FileBrowserVisibilityRequest import FileBrowserVisibilityRequest
from app.api.schemas.response.FileBrowserVisibilityChangeResponse import (
    FileBrowserVisibilityChangeResponse,
)
from app.api.schemas.response.FileBrowserVisibilityResponse import FileBrowserVisibilityResponse
from app.app import app
from app.service.depends import get_file_browser_service
from app.service.file_browser import FileBrowserService

Files = Annotated[FileBrowserService, Depends(get_file_browser_service)]


@app.get("/file-browser/visibility")
async def file_browser_visibility(files: Files) -> FileBrowserVisibilityResponse:
    return FileBrowserVisibilityResponse.from_domain(await run_read(files.visibility))


@app.patch("/file-browser/visibility")
async def change_file_browser_visibility(
    payload: FileBrowserVisibilityRequest, files: Files
) -> FileBrowserVisibilityChangeResponse:
    return FileBrowserVisibilityChangeResponse.from_domain(
        await run_read(lambda: files.change_visibility(payload.paths, ignored=payload.ignored))
    )
