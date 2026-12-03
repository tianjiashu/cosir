"""终端权限的跨层事实：会话的持久化模式，与单条命令在请求批准模式下申请的提权档位。

两者都不改变文件工具的权限。用户长期放行的本机通信目标见 ``terminal_sandbox_grants``。
"""

import sys
from typing import Literal

TerminalPermissionMode = Literal["request_approval", "full_access"]

TerminalEscalation = Literal["in_sandbox", "no_sandbox"]
"""单条命令的提权档位，都要用户逐条批准：``in_sandbox`` 留在沙箱里加 IP 网络与工作区外写入（控制目录
仍只读、系统数据仍禁读）；``no_sandbox`` 这条命令不进沙箱，等同完全访问。不提权时参数为 ``None``。"""


def sandbox_has_private_loopback() -> bool:
    """不提权的沙箱命令能否用沙箱自己的回环（起服务、连本地端口）。

    只有 Linux：Worker 用 bwrap 把命令放进新网络命名空间，那里只有一张私有的 ``lo``，碰不到宿主回环
    （``terminal-worker/src/sandbox/linux_seccomp.rs``）。macOS 没有私有回环，回环就是宿主的，按用户
    放行开放（``TerminalSandboxGrants``）。平台判断只在这里，告诉模型沙箱能做什么时读它。
    """

    return sys.platform == "linux"
