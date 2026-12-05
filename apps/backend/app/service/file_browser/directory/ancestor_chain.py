"""祖先链：一棵目录树里从树根到当前目录各层的身份，遍历方据此判定目录链接是否指回自己的祖先（成环）。

「成环」是遍历的事实，不是路径本身的事实：同一个指向 ``~`` 的链接，在以 ``~/dotfiles`` 为根的树里是普通
目录，在以 ``~`` 为根的树里就是环。所以 ``FileEntry.classify`` 只回答「是什么」，成环交给持有树根的遍历方
（目录列表、名称搜索）。链按展示路径的父链取，不按解析后的路径：不同路径指向同一个内部文件夹仍可展开，
只有指回这条链本身才算环。身份比较见 ``file_identity``（不比路径字符串）。
"""

from __future__ import annotations

from dataclasses import dataclass
from pathlib import Path

from app.service.file_browser.file_models import FileEntry
from app.common.path.file_identity import FileIdentity


@dataclass(frozen=True)
class AncestorChain:
    identities: frozenset[FileIdentity]

    @classmethod
    def between(cls, root: Path, path: Path) -> AncestorChain:
        """``root`` 到 ``path``（含两端）各层的身份；调用方保证 ``root`` 是 ``path`` 本身或其展示路径上的祖先。

        异常:
            OSError: 某层不存在或无权访问。
        """
        current = path
        result = {FileIdentity.of(root)}
        while current != root:
            result.add(FileIdentity.of(current))
            current = current.parent
        return cls(frozenset(result))

    def enter(self, directory: Path) -> AncestorChain:
        """进入链上最后一层的子目录 ``directory`` 后的链（名称搜索往下走时用）。"""
        return AncestorChain(self.identities | {FileIdentity.of(directory)})

    def listed(self, path: Path, display: str) -> FileEntry:
        """列表里的一行（``FileEntry.listed``），目录指回这条链上任一层时改为不可用「目录链接形成循环」。"""
        entry = FileEntry.listed(path, display)
        if entry.kind != "directory":
            return entry
        try:
            looped = FileIdentity.of(path) in self.identities
        except OSError:
            # 判定与再取身份之间条目被删或换掉；与 listed 的读不了同一结局，不拖垮整个列表。
            return FileEntry(display, path.name, "unavailable", entry.symlink, "无法读取")
        if looped:
            return FileEntry(display, path.name, "unavailable", entry.symlink, "目录链接形成循环")
        return entry
