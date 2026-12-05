"""本机来源的位置：路径是本机绝对路径，界面看到的就是请求的路径（只做 ``normpath``、不解析链接，读的是链接的目标）。

界面读取不限目录，只拒设备与伪文件（``DeviceFiles``；受保护路径是 Agent 的规则，不挡用户）。不检查存在：
不存在由读取本身报 ``FileNotFoundError``，变化轮询照样盯着还没出现的路径。

树根是本机标签此刻的根，由请求带上（目录列表、名称搜索）；没带时以路径自身为根（``entry`` 只回答路径是
什么，从它打开的标签就以它为根）。成环按展示路径判祖先（树根与路径同样只 ``normpath``），与界面看到的树一致。
"""

from __future__ import annotations

import os
from pathlib import Path

from app.core.permission.device_files import DeviceFiles
from app.service.file_browser.location.file_location import FileLocation
from app.common.path.relative_path import has_nul


class LocalLocation(FileLocation):
    def __init__(self, raw: str, raw_root: str | None = None) -> None:
        self.raw = raw
        self.raw_root = raw_root

    def literal(self) -> Path:
        return self._normalize(self.raw)

    def target(self) -> Path:
        return self.literal()

    def display(self, path: Path) -> str:
        return path.as_posix()

    def tree_root(self) -> Path:
        path = self.literal()
        if self.raw_root is None:
            return path
        root = self._normalize(self.raw_root)
        if root != path and root not in path.parents:
            raise ValueError("树根必须是这个目录本身或它的上级目录")
        return root

    def scope(self) -> str:
        return f"local:{self.tree_root().as_posix()}"

    def at(self, raw: str) -> LocalLocation:
        return LocalLocation(raw, self.raw_root)

    def watch_anchors(self) -> frozenset[Path]:
        return frozenset()

    def log_data(self) -> dict[str, object]:
        return {"source": "local"}

    @staticmethod
    def _normalize(raw: str) -> Path:
        """请求路径规范成界面看到的写法。

        异常:
            ValueError: 不是绝对路径或含 NUL；目标是设备或伪文件。
        """
        if has_nul(raw) or not Path(raw).is_absolute():
            raise ValueError("路径必须是本机绝对路径")
        path = Path(os.path.normpath(raw))
        if DeviceFiles.current().reaches_device(path):
            raise ValueError("只能预览普通文件")
        return path
