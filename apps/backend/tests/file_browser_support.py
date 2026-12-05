"""文件浏览器用例的测试辅助：按位置直接跑名称搜索，拿到未分页的 ``SearchBatch`` 序列。"""

import threading

from app.common.path.file_identity import RootDirectory
from app.service.file_browser.file_browser_visibility import FileBrowserVisibility
from app.service.file_browser.file_models import SearchBatch
from app.service.file_browser.location.file_location import FileLocation
from app.service.file_browser.search.name_search import search_names


def name_search(
    location: FileLocation,
    query: str,
    cancelled: threading.Event | None = None,
    include_directories: bool = False,
) -> list[SearchBatch]:
    """与 ``FileBrowserService.search_pages`` 同样取树根、边界与隐藏设置，但不分页。"""
    root = location.tree_root()
    return list(
        search_names(
            root,
            RootDirectory.at(root),
            location.display,
            FileBrowserVisibility.read(),
            query,
            cancelled or threading.Event(),
            include_directories,
        )
    )
