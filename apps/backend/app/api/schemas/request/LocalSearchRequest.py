"""本机文件名搜索请求体：在 ``SearchRequest`` 之上带本机标签此刻的树根（绝对路径），只在它以下搜索。"""

from app.api.schemas.request.SearchRequest import SearchRequest


class LocalSearchRequest(SearchRequest):
    root: str
