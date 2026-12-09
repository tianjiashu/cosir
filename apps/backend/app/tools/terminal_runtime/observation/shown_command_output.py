"""模型看到的一条命令的输出：终端输出认已读（``TerminalOutputReads``）的输入单位。

两种来源交出同一个形状：一次性命令的结论（``CommandConclusion``，正文里的输出部分）与终端观察
（``render_observation``，按命令输出区间从画面行里切出的一段）。按命令分开交而不是交整段正文或整屏：
结局标记、提示符、别的命令的输出都不是这条命令打印的文件内容，混进比对会和极短的文件巧合相等。
"""

from __future__ import annotations

from dataclasses import dataclass
from pathlib import Path


@dataclass(frozen=True)
class ShownCommandOutput:
    """``lines`` 是模型逐字看到的输出行（无行号前缀、无表头，转义与超长行裁剪都已做过）。

    ``cwd`` 是命令启动时的目录，命令里的相对路径按它解析。``complete`` 只在这就是命令自己正常结束时的
    全部输出、且一行没少时为真：小文件只有这时才能凭「整段输出就是它」认作读全。
    """

    command: str
    cwd: Path
    lines: tuple[str, ...]
    complete: bool
