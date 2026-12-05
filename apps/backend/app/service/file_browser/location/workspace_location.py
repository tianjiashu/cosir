"""工作区来源的位置：路径相对工作区根，界面看到的也是相对路径。

只约束写法（相对、不含 ``..``），不约束链接目标：工作区里的链接指向哪里，界面就读哪里（用户看自己的文件；
范围与受保护路径是 Agent 的规则，见 ``PathResolver``）。目标只拒设备与伪文件（``DeviceFiles``）。
"""

from __future__ import annotations

from pathlib import Path, PurePosixPath

from app.core.permission.device_files import DeviceFiles
from app.common.host_platform import HostPlatform
from app.service.depends import get_workspace_crud
from app.service.file_browser.location.file_location import FileLocation
from app.common.path.relative_path import has_nul, has_parent_segment


class WorkspaceLocation(FileLocation):
    """构造只记工作区 id 与相对路径；工作区根在第一次解析时（工作线程里）读取并缓存在实例上。

    「工作区不在」（记录不存在或根目录已被删）抛 ``KeyError``，「文件不在」抛 ``FileNotFoundError``：两种结局
    在 HTTP 边界给出不同的错误码，前端按码区分展示。
    """

    def __init__(self, workspace_id: int, relative: str = "") -> None:
        self.workspace_id = workspace_id
        self.relative = relative
        self._root: Path | None = None

    @property
    def root(self) -> Path:
        if self._root is None:
            try:
                record = get_workspace_crud().get(self.workspace_id)
                self._root = Path(record.root_path).resolve(strict=True)
            except FileNotFoundError as exc:
                raise KeyError(f"workspace {self.workspace_id} root is missing") from exc
        return self._root

    def literal(self) -> Path:
        relative = self.relative
        if (
            has_nul(relative)
            or PurePosixPath(relative).is_absolute()
            or has_parent_segment(relative)
        ):
            raise ValueError("路径必须相对于工作区")
        if HostPlatform.current().windows and ("\\" in relative or ":" in relative):
            raise ValueError("路径必须使用工作区相对路径")
        target = self.root / relative
        if DeviceFiles.current().reaches_device(target):
            raise ValueError("只能预览普通文件")
        return target

    def target(self) -> Path:
        target = self.literal()
        target.resolve(strict=True)
        return target

    def display(self, path: Path) -> str:
        return path.relative_to(self.root).as_posix()

    def tree_root(self) -> Path:
        return self.root

    def scope(self) -> str:
        return f"workspace:{self.workspace_id}"

    def at(self, raw: str) -> WorkspaceLocation:
        location = WorkspaceLocation(self.workspace_id, raw)
        location._root = self._root
        return location

    def watch_anchors(self) -> frozenset[Path]:
        return frozenset({self.root})

    def log_data(self) -> dict[str, object]:
        return {"source": "workspace", "workspace_id": self.workspace_id}
