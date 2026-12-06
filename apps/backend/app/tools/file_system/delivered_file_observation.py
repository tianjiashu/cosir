"""把本机的一个文件或目录观察成交付记录形状（``DeliveredFile`` / ``DeliveredDirectory``）。

两处共用：``present_deliverables`` 观察 Agent 声明的交付，``FileFacts`` 观察文件工具新建的文件（产出清单）。
同一个文件只有一种记录：规范路径（``canonical_path``）是判等值，在工作区内时另给相对工作区根的 POSIX 路径，
类型、大小与位图尺寸读文件头得出。
"""

from pathlib import Path

from app.common.host_platform import HostPlatform
from app.common.path.file_identity import RootDirectory
from app.models.deliverable_file import DeliveredDirectory, DeliveredFile
from app.service.file_browser.content.file_content import inspect_file


def observe_delivered(
    resolved: Path, workspace: RootDirectory, caption: str | None
) -> DeliveredFile | DeliveredDirectory | None:
    """观察 ``resolved``；既不是普通文件也不是目录（含已不存在）时返回 None。

    读取规则（受保护路径、设备）由调用方在解析路径时判过，这里只读文件头，句柄处另挡设备。

    异常:
        OSError / ValueError: 无权访问、磁盘不提供文件号、句柄报出越界的名字等，由调用方归为这一项失败。
    """

    absolute = HostPlatform.current().canonical_path(resolved)
    relative = workspace.relative(absolute)
    workspace_path = relative.as_posix() if relative is not None else None
    if resolved.is_dir():
        return DeliveredDirectory(
            workspace_path=workspace_path, absolute_path=str(absolute), caption=caption
        )
    if not resolved.is_file():
        return None
    info = inspect_file(absolute, str(absolute))
    return DeliveredFile(
        workspace_path=workspace_path,
        absolute_path=str(absolute),
        caption=caption,
        kind=info.kind,
        size=info.size,
        width=info.width,
        height=info.height,
    )
