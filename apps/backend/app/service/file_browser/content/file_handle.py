"""界面读取打开文件的唯一入口：打开后按句柄判定，避免软链接在检查和打开之间被替换成设备或伪文件。"""

import os
from collections.abc import Iterator
from contextlib import contextmanager
from pathlib import Path
from typing import BinaryIO

from app.core.permission.device_files import DeviceFiles
from app.common.host_platform import HostPlatform


@contextmanager
def regular_file(path: Path) -> Iterator[BinaryIO]:
    """打开后、读取前校验一次句柄：必须是普通文件，且真实路径不在伪文件树里（``DeviceFiles.rejects_opened``）。

    非阻塞打开避免 FIFO 挂死线程。入口按路径做过的检查挡不住检查之后、打开之前换掉的链接，这里是最后一道。
    界面读取不限范围：链接指向哪里就读哪里（受保护路径与工作区范围是 Agent 的规则，见 ``PathResolver``）。

    异常:
        ValueError: 不是普通文件，或是设备、伪文件。
    """
    descriptor = os.open(path, HostPlatform.current().regular_file_open_flags())
    with os.fdopen(descriptor, "rb") as source:
        if DeviceFiles.rejects_opened(descriptor):
            raise ValueError("只能预览普通文件")
        yield source
