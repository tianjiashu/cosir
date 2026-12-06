"""execute_terminal 工具的参数契约（按宿主平台分两个独立模型）。

本模块只定义模型可下发、门禁可校验的参数模型，不含任何执行逻辑。工具名始终是
``execute_terminal``：平台差异只体现在参数模型上，不产生第二个工具。

模型划分：

- ``WindowsExecuteTerminalArgs``：Windows 宿主，``shell`` 只收 cmd.exe / PowerShell 系列，
  ``command`` / ``workdir`` 按 Windows 语法（cmd 变量、``C:\\`` 路径）说明。
- ``MacExecuteTerminalArgs``：macOS 宿主，``shell`` 只收 POSIX shell，``command`` /
  ``workdir`` 按 POSIX 语法（``$VAR``、``/Users/...`` 路径）说明。

两个类是各自独立的完整契约（各自声明全部字段），不共享基类：平台差异不仅是 ``shell``
的取值集合，还包括命令语法与路径语法的说明，写成两个自洽的类后，读任何一个类都能拿到该平台
完整的下发契约。把「另一平台才存在的 shell」暴露给模型只会诱导必然失败的调用（例如在 macOS
上请求 ``cmd``），因此在参数契约层就按平台收口。

``resolve_execute_terminal_args_model`` 是唯一的平台选择入口，按 ``HostPlatform.current()`` 选
（测试经 ``use_platform`` 夹具切换）。非 Windows 宿主（macOS，以及开发态的 Linux 等 POSIX 系统）共用
``MacExecuteTerminalArgs``：二者的命令执行语义相同（``/bin/sh`` 语义 + POSIX 路径语法）。
"""

from typing import Literal

from pydantic import BaseModel, ConfigDict, Field

from app.common.host_platform import HostPlatform
from app.core.tool.validation.omittable_argument import OmittableStr
from app.models.terminal_permissions import TerminalEscalation
from app.tools.shell.host_shells import PosixShell, WindowsShell
from app.tools.tool_models.call_intent import intent_field

# shell 取值由 shell 目录按平台声明，这里只在前面加上本工具语义的 auto（/bin/sh 或 COMSPEC）。
WindowsExecuteTerminalShell = Literal["auto", WindowsShell]
MacExecuteTerminalShell = Literal["auto", PosixShell]

# 两个平台取值的并集，供 handler 侧类型标注使用（同源派生，不另写一份字面量）。
ExecuteTerminalShell = WindowsExecuteTerminalShell | MacExecuteTerminalShell

# 命令级超时：handler 按它缺省与钳制，模型可见描述按它插值，二者同源。命令在后端线程里跑、可转到
# 后台，超时由执行后端杀进程树，没有外层工具子进程的硬超时，所以上限可以覆盖长构建与测试。缺省值
# 只给前台：后台命令属于 Session，缺省不限时（开发服务器要常驻）。
DEFAULT_COMMAND_TIMEOUT_S = 300.0
MAX_COMMAND_TIMEOUT_S = 3600.0

# 「长命令」的门槛：工具描述据它劝模型用后台，前台跑满它的命令在结果里提醒一次（``CommandConclusion``），两处同源。
LONG_FOREGROUND_S = 60.0

# 后台命令「答复后照常运行、结论回来叫醒模型」只在这里说一次，工具描述不复述。
_BACKGROUND_DESCRIPTION = (
    "true returns immediately with a terminal_id; the command keeps running after you answer, "
    "and its result arrives later as a <background_result> message that resumes you. "
    "terminal_read reads its output meanwhile. false or null waits here until the command ends. "
    "Use wait_messages only for background work that will finish on its own."
)

# 两档提权都只对这一条命令有效、都要用户批准。沙箱内一次给足网络与工作区外写入，模型不必猜命令会写
# 哪些目录（缓存、全局安装）；碰不到的本机程序（其他 App、Unix socket、钥匙串、系统进程）才要出沙箱。
# 用户长期放行的目标不必提权，当前有哪些由终端权限通知列出。
# 申请规则只写在这里（通知只指过来）：先说何时不用——读不受限、默认不填、拿到被拦证据再申请——
# 再说各档给什么；只写「给什么」的旧描述让模型每条命令都预先申请（批准卡一条接一条）。
_ESCALATION_DESCRIPTION = (
    "Null by default. Escalate up front only when the command obviously needs it (installs, "
    "downloads, git fetch/push, writing outside the writable roots); otherwise run it plain and "
    "escalate only after a failure shows the sandbox blocked it (Operation not permitted, DNS or "
    "connection errors). Reading never needs escalation. 'in_sandbox' adds IP network (including "
    "localhost and listening ports) and writes anywhere except Cosir data and control directories. "
    "'no_sandbox' runs with no sandbox: only for what 'in_sandbox' still cannot reach and the user "
    "has not granted (other apps, GUI tools such as open/osascript, Unix sockets such as ssh-agent "
    "or docker, the keychain). Each escalation interrupts the user for approval."
)

# 命令一眼看不懂、申请升级都是终端独有的，所以意图的这两句补充只写在这里；审批卡也显示意图。
_INTENT_GUIDANCE = (
    "When the command is hard to read at a glance (pipes, unusual flags, an inline script), say "
    "what the whole command achieves, not just its first step. When escalating, also say what the "
    "command needs beyond the sandbox: the user approves from this."
)

# 只写语义与取值范围；「长会话调大并转后台」是选用决策，在工具描述里说一次。
_TIMEOUT_DESCRIPTION = (
    "Seconds before the command and every process it started are stopped and the call fails. "
    f"Capped at {MAX_COMMAND_TIMEOUT_S:g}. Null means {DEFAULT_COMMAND_TIMEOUT_S:g} in the "
    "foreground and no limit in the background."
)


class WindowsExecuteTerminalArgs(BaseModel):
    # 与 MacExecuteTerminalArgs 是两份互不继承的完整契约，平台差异（shell 取值、命令与路径语法）
    # 只落在下列字段描述里——模型可见说明只有这一个来源，模型级 description 会被剥离。

    model_config = ConfigDict(strict=True, extra="forbid")

    intent: str = intent_field(_INTENT_GUIDANCE)
    shell: WindowsExecuteTerminalShell = Field(
        default="auto",
        description=(
            "Shell that interprets command. 'auto' uses cmd.exe syntax (dir, type, where, %VAR%, "
            "&&); 'powershell' (Windows PowerShell) and 'pwsh' (PowerShell 7) use PowerShell "
            "syntax (Get-ChildItem, $env:VAR, ;). Do not mix the two in one command."
        ),
    )
    command: str = Field(
        min_length=1,
        description=(
            "Command or multi-line script (e.g. several lines or a here-string), interpreted as "
            "a whole by the selected shell: quoting, expansion, pipes, and redirection follow it."
        ),
    )
    escalation: TerminalEscalation | None = Field(default=None, description=_ESCALATION_DESCRIPTION)
    timeout: float | None = Field(default=None, gt=0, description=_TIMEOUT_DESCRIPTION)
    workdir: OmittableStr = Field(
        default=None,
        description=(
            "Directory to run in, e.g. C:\\repo\\src or src: absolute, or "
            "relative to the workspace root. Null runs the command in the workspace root. "
            "It must already exist."
        ),
    )
    background: bool | None = Field(default=None, description=_BACKGROUND_DESCRIPTION)


class MacExecuteTerminalArgs(BaseModel):
    # 字段描述按 POSIX 语义给出，Linux 等 POSIX 宿主共用（平台差异只落在这里，同上）。

    model_config = ConfigDict(strict=True, extra="forbid")

    intent: str = intent_field(_INTENT_GUIDANCE)
    shell: MacExecuteTerminalShell = Field(
        default="auto",
        description=(
            "Shell that interprets command. 'auto' uses /bin/sh, not the interactive login zsh: "
            "the user's login PATH (Homebrew, nvm, pyenv) applies, but rc aliases and shell "
            "functions do not. 'bash', 'zsh', 'fish', or 'pwsh' enable that shell's own syntax "
            "(bash [[ ]], zsh arrays, fish builtins)."
        ),
    )
    command: str = Field(
        min_length=1,
        description=(
            "Command or multi-line script (e.g. several lines or a heredoc), interpreted as a "
            "whole by the selected shell: quoting, $VAR expansion, pipes, and redirection follow "
            "it."
        ),
    )
    escalation: TerminalEscalation | None = Field(default=None, description=_ESCALATION_DESCRIPTION)
    timeout: float | None = Field(default=None, gt=0, description=_TIMEOUT_DESCRIPTION)
    workdir: OmittableStr = Field(
        default=None,
        description=(
            "Directory to run in, e.g. /Users/me/repo/src or src: absolute, "
            "or relative to the workspace root. Null runs the command in the workspace root. "
            "It must already exist."
        ),
    )
    background: bool | None = Field(default=None, description=_BACKGROUND_DESCRIPTION)


def resolve_execute_terminal_args_model() -> (
    type[WindowsExecuteTerminalArgs] | type[MacExecuteTerminalArgs]
):
    """按宿主平台返回 execute_terminal 应使用的参数模型。

    Windows 宿主返回 :class:`WindowsExecuteTerminalArgs`；其它平台（macOS 及 Linux 等 POSIX 宿主）返回
    :class:`MacExecuteTerminalArgs`，二者命令执行语义一致。与 shell 探测同问 ``HostPlatform.current()``：
    口径一旦分叉，会选中 Windows 契约却按 POSIX 探测 shell，使模型可见 enum 出现本平台不存在的取值。
    """

    return WindowsExecuteTerminalArgs if HostPlatform.current().windows else MacExecuteTerminalArgs
