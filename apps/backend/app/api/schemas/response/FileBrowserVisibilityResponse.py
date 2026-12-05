"""文件浏览器隐藏设置投影；与领域 ``FileBrowserVisibility`` 对应，路径是本机绝对路径（规范写法）。"""

from pydantic import BaseModel

from app.service.file_browser.file_browser_visibility import FileBrowserVisibility


class FileBrowserVisibilityResponse(BaseModel):
    ignored_paths: list[str]
    revision: str

    @classmethod
    def from_domain(cls, visibility: FileBrowserVisibility) -> "FileBrowserVisibilityResponse":
        return cls(ignored_paths=list(visibility.ignored_paths), revision=visibility.revision)
