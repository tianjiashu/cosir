"""受保护路径：Agent 的文件工具不得读写的 cosir 自身数据（唯一事实源）。

系统 ``.cosir`` 里有 ``.env`` 与 ``config/models.json``（模型 Key）、MCP 配置、业务库与日志，Agent
读到就等于拿到凭据与全部对话历史，写进去就能改 cosir 自己的配置，所以整棵子树禁读禁写。三处可读例外
（:meth:`ProtectedPaths.readable_roots` 是唯一登记处，沙箱终端的读例外也从它推导）：

- cosir 专属 Skill 目录 ``skills/`` 只读放行：Skill 正文过长时，``skill`` 工具会让模型按绝对路径用
  ``read_file`` 读剩下的部分；不放行写，Agent 改不了 cosir 专属 Skill（以后的内置 Skill 也在这一侧）。
- 会话临时目录 ``scratch/`` 整棵可读（父 Agent 读子 Agent 的中间产物、分叉读来源写过的东西），
  只有调用方传入的「本会话的临时目录」可写。里面只有 Agent 自己的工作产物，没有凭据。
- 图片附件库 ``attachments/`` 只读：用户消息与工具结果给出原图路径，Agent 按原图裁剪看细节，要处理就复制到
  自己的临时目录。不放行写：视图与原件按内容寻址，改了就和历史里的引用对不上。

根目录来自路径变量（``system_cosir_dir()`` 随 ``CODING_AGENT_DATA_DIR`` 与测试 ``override`` 变化），每次
:meth:`ProtectedPaths.current` 现取，不写死、不缓存。终端一侧的对应规则见 ``docs/development/terminal-permissions.md``。

消费方：``PathResolver`` 的读入口（读一份文件、读一个范围）与写入口，搜索遍历的剪枝，Skill 文件
读取（外部软链可能指进这里；Skill 文件同时供 Agent 加载与配置页预览）。只挡 Agent，不挡用户：界面的文件
面板（工作区文件与本机文件接口）不经这里，用户看自己的数据不受限，只拒设备与伪文件（``device_files``）。
工作区 ``.cosir`` 不在这里：它可读（下载、超长输出日志），拒写由
``PathResolver`` 的保留区规则负责。终端、浏览器的 ``file://`` 不经这里，要等命令沙箱与浏览器权限
（AGENTS 待办「安全与权限」）。
"""

from __future__ import annotations

import unicodedata
from dataclasses import dataclass
from pathlib import Path

from app.common.path.file_identity import FileIdentity, RootDirectory
from app.common.path.system_cosir import (
    system_attachments_dir,
    system_cosir_dir,
    system_cosir_skills_dir,
    system_scratch_dir,
)


def _root_or_none(path: Path) -> RootDirectory | None:
    """根不存在时没有东西要保护（运行期 cosir 启动即创建系统 ``.cosir``，skills 目录可能还没有）。"""

    try:
        return RootDirectory.at(path)
    except FileNotFoundError:
        return None


@dataclass(frozen=True)
class ProtectedPaths:
    """某一时刻的受保护根与只读例外；按调用现取，判断时不再读路径变量。

    判定按文件身份（``RootDirectory``）而不是字符串：大小写变体（``~/.COSIR``）、firmlink 前缀
    （``/System/Volumes/Data/...``）、Unicode 规范化不同的写法都指向同一个目录，都要拦住。
    """

    root: RootDirectory | None
    # 子树内可读的例外（见 :meth:`readable_roots`）；还不存在的不在其中。
    readable: tuple[RootDirectory, ...]

    @staticmethod
    def readable_roots() -> tuple[Path, ...]:
        """受保护子树里 Agent 可读的目录：Skill 目录、全部会话临时目录与图片附件库。

        唯一登记处：文件工具（:meth:`current`）与沙箱终端的读例外（``ExecutionPolicy``）都从这里取，
        加一个口子只改这里。
        """

        return (system_cosir_skills_dir(), system_scratch_dir(), system_attachments_dir())

    @classmethod
    def current(cls) -> ProtectedPaths:
        readable = (_root_or_none(path) for path in cls.readable_roots())
        return cls(_root_or_none(system_cosir_dir()), tuple(root for root in readable if root is not None))

    def denies_read(self, path: str | Path) -> bool:
        """路径（跟随符号链接后）是否禁读：在受保护子树内，且不在可读例外里。"""

        if self.root is None or not self.root.contains(path):
            return False
        return not any(root.contains(path) for root in self.readable)

    def denies_write(self, path: str | Path, *, own_scratch: Path | None = None) -> bool:
        """路径是否禁写：受保护子树内一律不可写，只有 ``own_scratch``（调用方会话的临时目录）例外。

        例外由调用方逐次传入而不是挂在本类上：本类是进程级规则，不知道是哪个会话在写；别的会话的临时目录
        仍然禁写。目录还不存在时不放行（由会话生命周期在驱动开始前建好）。
        """

        if self.root is None or not self.root.contains(path):
            return False
        if own_scratch is None:
            return True
        scratch = _root_or_none(own_scratch)
        return scratch is None or not scratch.contains(path)

    def is_denied_root(self, directory: Path) -> bool:
        """``directory`` 是否正是受保护根，供遍历剪枝。

        遍历不跟随链接，对每个子目录都 ``stat`` 太贵：先比目录名（NFC + casefold，大小写与 Unicode 写法
        不同仍算同名），同名才比身份。Windows 上 ``DirEntry`` 给的文件号恒为 0，所以这里用 ``os.stat``。
        剪掉受保护根后其下的 ``skills/`` 不会被遍历到，要搜 Skill 就以 Skill 目录为起点。
        """

        if self.root is None or _folded(directory.name) != _folded(self.root.path.name):
            return False
        try:
            return FileIdentity.of(directory) == self.root.identity
        except OSError:
            return False

    def denial_message(self, path: str, *, write: bool) -> str:
        """面向模型的拒绝说明。"""

        root = system_cosir_dir()
        if write:
            return (
                f"path is inside cosir's own data directory ({root}): {path}. Files there "
                "cannot be modified by tools, except in this session's own scratch directory."
            )
        return (
            f"path is inside cosir's own data directory ({root}): {path}. It holds settings, "
            f"API keys and conversation history and cannot be read; only skills under "
            f"{system_cosir_skills_dir()}, session scratch directories under "
            f"{system_scratch_dir()} and images under {system_attachments_dir()} are readable."
        )


def _folded(name: str) -> str:
    return unicodedata.normalize("NFC", name).casefold()
