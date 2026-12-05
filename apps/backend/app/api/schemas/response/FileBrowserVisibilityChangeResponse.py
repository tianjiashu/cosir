"""文件浏览器隐藏设置变更投影；与领域 ``VisibilityChange`` 对应。"""

from pydantic import BaseModel

from app.api.schemas.response.FileBrowserVisibilityResponse import FileBrowserVisibilityResponse
from app.service.file_browser.file_browser_visibility import VisibilityChange


class FileBrowserVisibilityChangeResponse(BaseModel):
    settings: FileBrowserVisibilityResponse
    changed_paths: list[str]

    @classmethod
    def from_domain(cls, change: VisibilityChange) -> "FileBrowserVisibilityChangeResponse":
        return cls(
            settings=FileBrowserVisibilityResponse.from_domain(change.settings),
            changed_paths=list(change.changed_paths),
        )
