"""文件浏览器的后端用例：工作区文件与本机文件两种来源（``location/``）共用的目录浏览（``directory/``）、
文件内容（``content/``）、查找（``search/``）、变化轮询与系统级隐藏设置，由门面 ``FileBrowserService`` 统一对外。

包入口只导出 API 与装配层要用的门面、轮询比对与冲突异常；交付记录等其他能力需要文件识别时直接引用
``content/`` 下的模块。
"""

from app.service.file_browser.file_browser_service import FileBrowserService
from app.service.file_browser.file_models import FileConflictError
from app.service.file_browser.file_watch import WatchedPaths

__all__ = ["FileBrowserService", "FileConflictError", "WatchedPaths"]
