"""文件浏览器隐藏设置的修改请求体：``paths`` 是本机绝对路径（规范化在领域层）。"""

from pydantic import BaseModel, Field


class FileBrowserVisibilityRequest(BaseModel):
    paths: list[str] = Field(min_length=1, max_length=1000)
    ignored: bool
