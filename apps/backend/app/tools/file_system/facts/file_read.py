"""模型读到过的文件版本与覆盖范围。"""

from __future__ import annotations

from pydantic import BaseModel, ConfigDict

from app.tools.file_system.facts.file_version import FileVersion


class FileRead(BaseModel):
    """模型看到的文件版本及覆盖范围。

    超长行只显示开头也算读到：read_file 没有别的办法看到行的其余部分，不算的话这类文件（压缩过的 JS、
    单行 JSON）永远凑不齐全文、``write_file`` 无法覆盖它；截断标记会告诉模型这一行没显示完。
    """

    model_config = ConfigDict(frozen=True)
    path: str
    version: FileVersion
    whole: bool = False
    lines: tuple[tuple[int, int], ...] = ()
    total_lines: int | None = None
