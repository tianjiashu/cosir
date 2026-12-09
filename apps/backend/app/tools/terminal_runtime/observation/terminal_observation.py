"""一个终端的 Agent 观察事实：逻辑行缓冲 + shell 集成语义（命令边界、退出结果、cwd）。

会话的命令事件来自 shell 集成；运行中的 ``execute_terminal`` 命令用同一词表合成（``RunningCommand``），
输出经 ``pipe_output`` 写入。命令只由这些事件创建；输入接受、输出静默与提示符文字都不构成命令返回。命令输出区间按
「事件到达时光标所在逻辑行」记录：worker 保证语义事件前的输出与屏幕快照先到，因此事件时刻的
光标位置就是命令输出的边界。

线程模型：由所属终端的锁串行访问；不做 IO、不写数据库。
"""

from __future__ import annotations

import time
from collections import deque
from collections.abc import Sequence
from dataclasses import dataclass
from typing import Any, ClassVar, Literal

from app.tools.terminal_runtime.errors import TerminalError
from app.tools.terminal_runtime.observation.line_buffer import TerminalLineBuffer

# 只有用户会发起命令：Agent 只把一行填进提示符，回车只能由用户按。
# 让 tty 里还没回车的键入作废或提交的字节：回车、换行、Ctrl-C（tty 丢弃输入）、Ctrl-U（删整行）。
_LINE_ENDS = frozenset(b"\r\n\x03\x15")
# 退格：Delete（多数终端的退格键）与 Ctrl-H。
_ERASE_CHAR = frozenset(b"\x7f\x08")

InputSource = Literal["user"]
# 这个提示符上的输入是谁写的：Agent 只能往空行里填一次，之后用户的任何按键都让这一行归用户。
PromptInput = Literal["agent", "user"]

# 一条命令的状态。结束有三种，区别在「命令是不是真的不在跑了」：
# - returned：shell 报告返回，带退出结果；
# - ended：确知已经结束、但没有退出结果（提示符回来了却没收到返回事件、又开了一条新命令、Agent 的
#   命令被停止或超时）；
# - tracking_ended：跟丢了，命令可能还在跑或下落不明（会话结束、shell 集成不可用、worker 失联）。
# ``until=command_returned`` 只认前两种：把跟丢当成返回，会让 Agent 以为被打断的命令已经跑完。
CommandStatus = Literal["executing", "returned", "ended", "tracking_ended"]
COMMAND_FINISHED: frozenset[CommandStatus] = frozenset({"returned", "ended"})

# 在下一次读取输入（提示符已打印之后）才报告 returned 的 shell：结束行取光标行 - 1。
_RETURN_AFTER_PROMPT_SHELLS = frozenset({"powershell", "pwsh"})


@dataclass
class TerminalCommand:
    """一条由集成事件界定的命令；``status`` 见 :data:`CommandStatus`。

    ``end_line`` 在命令离开 executing 时确定；``result`` 是集成报告的原样结果（含 ``code``），只在
    returned 时有值；``reason`` 只在 ended / tracking_ended 时有值。
    ``started_by`` 取命令开始时最近一次被接受输入的来源（会话启动脚本等无输入时为 None）：集成事件
    不带发起方，而回车一定先于 ``command_started`` 送达，所以「最近一次输入」就是发起命令的那次。
    ``cwd`` 是命令开始时 shell 所在目录（最近一次提示符报告的；运行中的命令是它的执行目录），命令原文里的
    相对路径按它解析（终端输出的已读证据用）；还没收到过提示符时为 None。
    """

    number: int
    command: str
    start_line: int
    started_by: InputSource | None
    cwd: str | None
    status: CommandStatus = "executing"
    result: dict[str, Any] | None = None
    reason: str | None = None
    end_line: int | None = None

    @property
    def output_lines(self) -> tuple[int, int] | None:
        """已结束命令的输出行闭区间；末行早于起始行（命令无输出）或尚未结束时为 None。"""
        end = self.end_line
        return (self.start_line, end) if end is not None and end >= self.start_line else None

    def has_output_in(self, first: int, last: int) -> bool:
        """命令的输出与逻辑行区间 ``first..last`` 相交；执行中的命令输出从起始行一直延伸到末尾。"""
        if self.status == "executing":
            return self.start_line <= last
        output = self.output_lines
        return output is not None and output[0] <= last and first <= output[1]


class TerminalObservation:
    """逻辑行 + shell 状态；``information_version`` 在任何 Agent 可见变化时推进。

    ``prompt_input`` 是「这个提示符出现之后，这一行被谁写过」：``None`` 是空行，``agent`` 是只有 Agent
    填入过，``user`` 是用户碰过。它同时是 Agent 填入的准入依据（只有空行能填，同一个提示符至多填一次）
    与「Agent 填的命令用户还没碰过」的事实（:attr:`prefill_pending`），所以用一个值、不拆成两个标志。
    它只在 ``shell_prompt`` 到达时复位，与屏幕内容无关；复位时用户还有没回车的键入（命令运行时预先敲的，
    还在 tty 里等行编辑器读）就记为 ``user``，见 :meth:`note_user_input`。

    最近的命令保留 :attr:`kept_commands` 条（:meth:`commands_with_output_in`）：一次读取可能同时看到好几条
    命令的输出，已读证据要知道这些输出各是哪条命令打印的；更早的命令认不出只是少记已读，不影响其他事实。
    """

    kept_commands: ClassVar[int] = 64

    def __init__(self, shell_kind: str, integration: str) -> None:
        self.shell_kind = shell_kind
        self.buffer = TerminalLineBuffer()
        self.information_version = 0
        self.last_output_at = time.monotonic()
        self.phase = "unknown"
        self.cwd: str | None = None
        self.command_counter = 0
        self._commands: deque[TerminalCommand] = deque(maxlen=self.kept_commands)
        self.integration_status = "starting" if integration == "auto" else "off"
        self.prompt_input: PromptInput | None = None
        # 用户最近一次回车之后送进 tty、还没被消费的键入字节数（近似，见 :meth:`note_user_input`）。
        self._typed_ahead = 0

    @property
    def prefill_pending(self) -> bool:
        """Agent 填入的命令还停在提示符上、用户没碰过：在等用户回车。"""
        return self.phase == "editing" and self.prompt_input == "agent"

    @property
    def latest_command(self) -> TerminalCommand | None:
        return self._commands[-1] if self._commands else None

    def commands_with_output_in(self, first: int, last: int) -> list[TerminalCommand]:
        """保留的命令里输出与逻辑行区间 ``first..last`` 相交的，按开始先后。"""
        return [command for command in self._commands if command.has_output_in(first, last)]

    @property
    def active_command(self) -> TerminalCommand | None:
        command = self.latest_command
        return command if command is not None and command.status == "executing" else None

    def output_arrived(self) -> None:
        self.last_output_at = time.monotonic()

    def append_history(self, lines: list[str]) -> None:
        """滚出屏幕的行（worker 按预算分片，总在随后的屏幕事件之前）。"""
        self.buffer.append_history(lines)
        self.information_version += 1

    def update_screen(self, screen: dict[str, Any]) -> bool:
        """应用屏幕事件；返回几何尺寸是否变化（供交互通道推送 geometry 帧）。"""
        resized = (self.buffer.rows, self.buffer.columns) != (screen["rows"], screen["columns"])
        self.buffer.apply(screen)
        self.information_version += 1
        return resized

    def pipe_output(self, lines: Sequence[str], pending: str) -> None:
        """管道来源的输出：写进行缓冲、推进信息版本、记下最近输出时刻（output_quiet 等待用）。"""
        self.buffer.append_lines(lines, pending)
        self.output_arrived()
        self.information_version += 1

    def shell_event(
        self, event: dict[str, Any], *, last_input_by: InputSource | None = None
    ) -> str | None:
        """应用一条集成事件，返回用于日志的事件名；与当前状态矛盾的事件收敛跟踪而不报错。

        ``last_input_by`` 由会话 runtime 给出，只在 ``command_started`` 时记为命令发起方。
        执行模式没有 shell：运行中命令的开始与结束也按同一词表喂进来，由 ``RunningCommand`` 负责。
        """
        kind = event["kind"]
        if kind == "ready":
            self.integration_status = "ready"
        elif kind == "unavailable":
            self.end_tracking(event["reason"])
            self.integration_status = "unavailable"
        elif kind == "command_started":
            if self.active_command is not None:
                # 新命令开始了，上一条一定已经不在跑，只是没收到它的返回事件。
                self.end_command("unexpected_command_boundary")
            self.command_counter += 1
            self.phase = "executing"
            self._commands.append(
                TerminalCommand(
                    number=self.command_counter,
                    command=event["command"][:1024],
                    start_line=self.buffer.cursor_line,
                    started_by=last_input_by,
                    cwd=self.cwd,
                )
            )
        elif kind == "command_returned":
            command = self.active_command
            if command is None:
                return None
            command.status = "returned"
            command.result = event["result"]
            command.end_line = self._end_line()
            self.phase = "unknown"  # 只有随后的 prompt 标记才证明回到输入阶段。
        elif kind == "shell_prompt":
            if self.active_command is not None:
                # 提示符回来了：命令已经结束，只是没收到返回事件。
                self.end_command("prompt_without_command_result")
            self.phase = "editing"
            self.cwd = event.get("cwd")
            # 命令运行时敲了没回车的字，行编辑器会把它读进这一行：这一行已经归用户。
            self.prompt_input = "user" if self._typed_ahead else None
            self._typed_ahead = 0
        else:
            raise TerminalError(f"unknown shell observation: {kind}")
        self.information_version += 1
        return str(kind)

    def _end_line(self) -> int:
        """命令输出末行：光标在行首说明输出以换行结束，末行是上一行。"""
        cursor = self.buffer.cursor_line
        if self.shell_kind in _RETURN_AFTER_PROMPT_SHELLS or self.buffer.cursor_column == 0:
            return cursor - 1
        return cursor

    def note_agent_prefill(self) -> None:
        """Agent 的填入入队成功（之后 worker 才写进 PTY）：这一行记为 Agent 填过。

        提示符上已有输入后，Agent 再填被拒（见会话运行时的填入准入），直到下一个 ``shell_prompt``
        把它复位；用户按键随后一律覆盖为 ``user``（改过、清空都算用户接手，见 :meth:`note_user_input`）。
        """
        self.prompt_input = "agent"

    def drop_agent_prefill(self) -> bool:
        """worker 没写进 Agent 的填入（写入时粘贴模式已关）：这一行回到没人写过；用户已接手时不动。"""
        if self.prompt_input != "agent":
            return False
        self.prompt_input = None
        return True

    def note_user_input(self, data: bytes) -> None:
        """用户原始按键送达（入队成功之后）：这一行归用户，并跟踪「回车之后还没回车的键入」。

        提示符标记只说明 shell 回到了输入阶段，不说明行是空的：命令运行时敲的字留在 tty 里，提示符出现
        后被行编辑器读进新的一行。tty 还剩多少没读的输入拿不到（规范模式下没回车的半行不计入可读字节），
        所以按字节近似：回车、换行，以及会清空输入的 Ctrl-C（tty 丢弃输入）、Ctrl-U（删整行）清零，
        退格减一，其余字节（含方向键这类转义序列：会调出历史，让行变非空）都算键入。全屏程序期间的按键由
        程序自己消费，不计。不进全屏、自己吃按键的程序（ssh、fzf）最后一下不是回车就退出时会多算，
        结果是 Agent 这一次不往这个终端填，偏保守。
        """
        self.prompt_input = "user"
        if self.buffer.alternate:
            return
        for byte in data:
            if byte in _LINE_ENDS:
                self._typed_ahead = 0
            elif byte in _ERASE_CHAR:
                self._typed_ahead = max(self._typed_ahead - 1, 0)
            else:
                self._typed_ahead += 1

    def end_command(self, reason: str) -> None:
        """正在执行的命令确知已经结束、但没有退出结果（见 :data:`CommandStatus` 的 ``ended``）。"""
        self._close_active("ended", reason)

    def end_tracking(self, reason: str) -> None:
        """跟丢了正在执行的命令：它可能还在跑，结局未知（见 :data:`CommandStatus` 的 ``tracking_ended``）。"""
        self._close_active("tracking_ended", reason)

    def _close_active(self, status: CommandStatus, reason: str) -> None:
        command = self.active_command
        if command is not None:
            command.status = status
            command.reason = reason
            command.end_line = self._end_line()
            self.information_version += 1
        self.phase = "unknown"
