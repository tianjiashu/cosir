"""文件浏览位置的契约：``FileBrowserService`` 只认它，两种来源的差异全部收在实现里。

两个生产实现：``WorkspaceLocation``（相对工作区根的路径）与 ``LocalLocation``（本机绝对路径）。差异只有
四件事——请求路径怎么解析成磁盘路径（写法校验与存在语义）、界面看到的写法、所在树的树根（成环判定与名称
搜索的边界），以及目录快照的作用域；读取、分页、隐藏与查找对两者是同一套逻辑。

所有方法可能碰磁盘或数据库，只在工作线程里调用（API 经 ``run_read`` 进线程）。
"""

from __future__ import annotations

from abc import ABC, abstractmethod
from pathlib import Path


class FileLocation(ABC):
    """一个来源里的一条请求路径；构造不做 IO、不校验，校验发生在解析时，异常因此落在 HTTP 边界的映射里。"""

    @abstractmethod
    def literal(self) -> Path:
        """请求路径在磁盘上的写法（保持界面看到的写法，不解析链接），不检查存在：变化轮询要盯还没出现的路径。

        异常:
            ValueError: 写法不合法，或目标是设备与伪文件（打开设备本身可能有副作用，所以打开前判）。
            KeyError: 工作区不存在（只有工作区来源）。
        """

    @abstractmethod
    def target(self) -> Path:
        """读取用的路径：在 :meth:`literal` 之上按来源的存在语义检查（工作区要求存在，本机交给读取本身报错）。

        异常:
            同 :meth:`literal`；另有 FileNotFoundError（工作区来源，目标不存在）。
        """

    @abstractmethod
    def display(self, path: Path) -> str:
        """``path``（这棵树下的磁盘路径）在界面上的写法：工作区为相对根的 POSIX 路径，本机为绝对路径。"""

    @abstractmethod
    def tree_root(self) -> Path:
        """这条路径所在树的树根：目录成环按树根到当前目录的祖先链判，名称搜索不跟出它。

        异常:
            ValueError: 树根不合法，或不是这条路径本身或其祖先（只有本机来源）。
        """

    @abstractmethod
    def scope(self) -> str:
        """目录快照的作用域键：同一棵树一个，换树根即换作用域、不复用快照。"""

    @abstractmethod
    def at(self, raw: str) -> FileLocation:
        """同一来源（同一工作区、同一树根）里的另一条请求路径；变化轮询逐条登记时用。"""

    @abstractmethod
    def watch_anchors(self) -> frozenset[Path]:
        """这个来源的变化轮询恒盯的路径：工作区盯根（被删或改名时前端据此显示工作区不在），本机没有。"""

    @abstractmethod
    def log_data(self) -> dict[str, object]:
        """结构化日志里标识来源的字段（``source`` 加来源自己的标识）。"""
