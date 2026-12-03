"""搜索 engine 的结构化错误。"""

from app.core.workflow.cancel.stop_cause import StopCause


class SearchError(Exception):
    """搜索失败的可分类基类；不负责构造 ToolObservation。"""


class SearchPathError(SearchError):
    """搜索路径用不了。消息说清原因与路径（英文、模型可见），``advice`` 是下一步；两种工具都经
    :meth:`for_model` 交给模型，不再各写一套。"""

    advice: str

    def for_model(self) -> str:
        return f"could not search {self}. {self.advice}"


class SearchPathNotFound(SearchPathError):
    """搜索路径不存在，或既不是文件也不是目录。"""

    advice = "Check the path; relative paths start at the workspace root."


class SearchPathUnreadable(SearchPathError):
    """搜索路径存在但读不了（权限等）：改路径之外模型修不了。"""

    advice = "Search a path you can read, or ask the user about access."


class SearchTimedOut(SearchError):
    """搜索超过 handler 的线程内协作式时间预算。"""

class SearchCancelled(SearchError):
    """搜索被取消；``cause`` 说明是谁停的，handler 据它告诉模型。"""

    def __init__(self, cause: StopCause) -> None:
        super().__init__(f"search cancelled: {cause}")
        self.cause = cause
