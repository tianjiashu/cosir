"""终端权限的跨层事实：会话的持久化模式，与单条命令在请求批准模式下申请的提权档位。

两者都不改变文件工具的权限。用户长期放行的本机通信目标见 ``terminal_sandbox_grants``。
"""

from typing import Literal

TerminalPermissionMode = Literal["request_approval", "full_access"]

TerminalEscalation = Literal["in_sandbox", "no_sandbox"]
"""单条命令的提权档位，都要用户逐条批准：``in_sandbox`` 留在沙箱里加 IP 网络与工作区外写入（控制目录
仍只读、系统数据仍禁读）；``no_sandbox`` 这条命令不进沙箱，等同完全访问。不提权时参数为 ``None``。"""
