"""搜索引擎忽略匹配器协议。

单一职责：定义 ``file_walker`` 在遍历时依赖的忽略判定接口，使 ``.fileignore`` 规则
（:class:`GitignoreMatcher`）、``.gitignore`` 规则（:class:`GitignoreMatcher`）与组合器
（:class:`CompositeIgnoreMatcher`）可以互换注入，互不耦合。

目录级判定（``match_dir``）命中即跳过整棵子树；文件级判定（``match_file``）命中即跳过该文件。
"""

from __future__ import annotations

from dataclasses import dataclass
from pathlib import Path
from typing import Protocol, runtime_checkable


@runtime_checkable
class IgnoreMatcher(Protocol):
    """搜索引擎注入的忽略匹配器协议。"""

    def match_dir(self, directory: Path) -> bool:
        """目录是否命中忽略规则；命中则其整棵子树不遍历。"""

        ...

    def match_file(self, file: Path) -> bool:
        """文件是否命中忽略规则；命中则不产出该文件。"""

        ...


@dataclass
class IgnoredPaths:
    """一次遍历里被忽略规则挡掉的路径数（目录算一条，不展开子树）。

    检索空手而归时据此告诉模型「可能被规则挡掉了」：显式给出被忽略目录里的路径同样搜不到，模型不知道就会
    以为文件不存在。
    """

    count: int = 0

    @staticmethod
    def note(count: int) -> str:
        """空结果时给模型的一句话；没挡掉东西时为空串，不加字。"""
        if count == 0:
            return ""
        return (
            f" {count} paths were skipped by .gitignore or .cosir/.fileignore, even when named explicitly; "
            "use read_file or the terminal for those."
        )


@dataclass(frozen=True)
class CountingIgnoreMatcher:
    """原样转交判定，命中时记一笔到 ``tally``。"""

    inner: IgnoreMatcher
    tally: IgnoredPaths

    def match_dir(self, directory: Path) -> bool:
        return self._count(self.inner.match_dir(directory))

    def match_file(self, file: Path) -> bool:
        return self._count(self.inner.match_file(file))

    def _count(self, hit: bool) -> bool:
        if hit:
            self.tally.count += 1
        return hit
