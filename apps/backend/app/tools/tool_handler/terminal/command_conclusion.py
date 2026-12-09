"""一条终端命令的结论：结局、给模型的正文与卡片终态，及它们投影成前台观察与后台消息的唯一一处。

结论在作业线程里拼一次（:meth:`CommandConclusion.of_execution`），之后只有两条去路：前台等待拿到它
组装工具观察（:meth:`to_observation`），转到后台的经登记表回投为 ``background_result``
（:meth:`to_background_result`）。两条路给模型的是同一段文字（前台观察的 ``content``；只有前台跑满门槛的多一句
提醒，见 :meth:`held_in_foreground`），观察状态、占位终态、
卡片短提示与唤醒范围都只从 ``end`` 与 ``stop_cause`` 推出，不从文案反推。

输出里逐字显示的文件当前行算模型读过（``TerminalOutputReads``），所以两条去路各带一份读取证据，各按模型在
那条去路上看到的命令输出算（:meth:`with_output_reads`）：前台是正文里的输出部分，后台是消息里转义过的输出。
只比对输出部分：结局标记、提醒、失败原因与结局提示是本工具写的字，不是命令打印的文件内容。
"""

from __future__ import annotations

from collections.abc import Sequence
from dataclasses import dataclass, replace
from datetime import UTC, datetime
from pathlib import Path
from typing import cast

from app.core.tool.execute.tool_output_budget import clip_head_tail
from app.core.tool.placeholder_settlement import RUN_STOPPED_REASON, USER_CANCELLED_REASON
from app.core.tool.results.tool_cancelled import tool_cancelled
from app.core.tool.results.tool_error import tool_error
from app.core.tool.results.tool_success import tool_success
from app.core.tool.schemas import TOOL_EXECUTE_TERMINAL, ToolExecutionContext, ToolObservation
from app.core.workflow.cancel.stop_cause import StopCause, StopPhase
from app.core.workflow.message_queue.message_bodies.background_result import BackgroundResultBody
from app.models.message_context.message_metadata.tool_message_metadata import ToolResultFacts
from app.tools.file_system.facts.file_version import FileVersion
from app.tools.terminal_runtime.command.command_output import CommandOutputSummary
from app.tools.terminal_runtime.command.execution_result import CommandEnd, ExecutionResult
from app.tools.terminal_runtime.observation.shown_command_output import ShownCommandOutput
from app.tools.tool_handler.terminal.terminal_output_reads import TerminalOutputReads
from app.tools.tool_models.terminal.execute_terminal_args import (
    LONG_FOREGROUND_S,
    MAX_COMMAND_TIMEOUT_S,
)

# 结局之后给模型的下一步提示，是正文的一部分（计入帧）。
_END_HINTS: dict[str, str] = {
    "timed_out": (
        f"Use a larger timeout (up to {MAX_COMMAND_TIMEOUT_S:g}s) "
        "or split the command into smaller steps."
    ),
    # 启动失败：什么也没执行。原因可能在命令（程序、工作目录），也可能在运行环境（沙箱路径、worker），
    # 后者模型修不了，所以按原因所在给两条路。
    "start_failed": (
        "Nothing ran. If the cause is in your command or workdir, fix it and run again; "
        "otherwise tell the user."
    ),
    # worker 失联、作业异常或结论丢失：命令可能已经执行。
    "worker_failed": (
        "The command may have run (fully or partly); check its effects before running it again."
    ),
}

# 正文 = 帧（结局标记、失败原因、结局提示）+ 命令输出。这次调用的正文上限（``output_budget_chars``）管整条
# 正文，命令输出的预算要先扣掉帧：帧在命令结束时才知道，落盘阈值在命令开始时就要定，所以按上界预留——标记约 20 字、提示约
# 130 字，失败原因是内部生成的短文案。帧不超过预留时正文恒在上限内，执行器的通用预算对本工具是空操作，
# 不会把标记里的全文路径截掉（写法同 ``read_file`` 的 ``page_frame_reserve``）。停止说明在帧之外、只有
# 取消的命令才有（一句），也落在这份余量里。
_RESULT_FRAME_RESERVE = 512

# 命令改动了本会话读过的文件时，结局标记后附一行提醒（终端写了什么只能事后按磁盘版本核对读过的文件）。
# 同样在命令开始时就从输出预算里预留；份额下限（``MIN_OUTPUT_CHARS``）远大于两份预留之和，固定预留即可。
_CHANGED_READS_NOTE_BUDGET = 800
_CHANGED_READS_LISTED = 8

# Agent 自己用 ``terminal_stop`` 停的与用户停的，卡片说法不同；其余停止原因（收回、删除、关闭）不回投。
_CANCEL_REASONS: dict[StopCause, str] = {StopCause.AGENT_STOPPED: RUN_STOPPED_REASON}


@dataclass(frozen=True)
class CommandConclusion:
    """一条命令的结论。

    ``content`` 是结局标记打头的正文（已在模型预算内）；``display_data`` 是卡片终态（原始输出的最近一段，
    UI 契约，不进模型、不截断），没有时卡片沿用原展示数据；``stop_cause`` 只在 ``end == "cancelled"`` 时
    由作业记上（:meth:`stopped`），说明谁停的；``held_s`` 只在前台跑满门槛时由工具记上（:meth:`held_in_foreground`）。
    ``output_pieces`` 是正文里模型看到的命令输出：没溢出时一整段，溢出时是截断标记两侧的头与尾两段（标记
    本身与它前后的空行是本工具写的字，不是命令输出，混进比对会把文件里紧挨省略区的空行连进相邻的块）；
    ``output_complete`` 表示它就是命令自己正常退出时的全部输出、没被截断；``reads`` / ``background_reads``
    是从它认出的读取证据，分别对应前台观察与后台消息（:meth:`with_output_reads`）。
    """

    end: CommandEnd
    content: str
    display_data: dict[str, object] | None = None
    stop_cause: StopCause | None = None
    held_s: float | None = None
    output_pieces: tuple[str, ...] = ()
    output_complete: bool = False
    reads: ToolResultFacts | None = None
    background_reads: ToolResultFacts | None = None

    @classmethod
    def of_execution(
        cls,
        result: ExecutionResult,
        summary: CommandOutputSummary,
        changed: Sequence[tuple[str, FileVersion | None]],
        display_data: dict[str, object],
        *,
        budget_chars: int,
    ) -> CommandConclusion:
        """拼出给模型的正文：结局标记、读过的文件被改的提醒、失败原因、整理后的命令输出、结局提示。

        ``budget_chars`` 是这次调用的正文上限，须与命令开始时交给 ``CommandOutput`` 的那份同源
        （:meth:`output_budget`）：落盘阈值与这里的裁剪是同一个数。

        标记与结局一一对应（:meth:`ExecutionResult.end_marker`），模型据它区分「成功但无输出」与「失败但无
        stderr」。正文在这里一次拼完、之后不再追加（停止说明只加在前面）：溢出时用 ``CommandOutput`` 已落盘
        的头尾拼出「头 + 标记 + 尾」，标记指向全文文件；若在这之后再追加文字，执行器的通用预算会截第二次，
        正好切掉中段的这个标记。
        """
        lines = [result.end_marker()]
        if changed:
            lines.append(cls._changed_reads_note(changed))
        if result.failure:
            lines.append(result.failure)
        content = "\n".join(lines)
        pieces, output = cls._bounded_output(summary, budget_chars)
        if output:
            content = f"{content}\n{output}"
        hint = _END_HINTS.get(result.end)
        if hint is not None:
            # 整理后的输出逐行带换行结尾，提示直接接在后面；没有输出时另起一行。
            content = f"{content}{hint}" if content.endswith("\n") else f"{content}\n{hint}"
        # 只有命令自己正常退出（``exited``）才是全部输出：超时、被停、被信号结束、启动失败都可能只打印了一部分，
        # 即使没溢出也不算（与终端观察里只认 shell 报告返回的命令同一口径）。
        complete = result.end == "exited" and not summary.overflowed
        return cls(result.end, content, display_data, output_pieces=pieces, output_complete=complete)

    @classmethod
    def lost(cls, reason: str) -> CommandConclusion:
        """拿不到命令自己的结论（作业异常、结论写不进消息队列）：与 worker 失联同一种结局，命令可能已执行、
        输出拿不回来；卡片沿用原展示数据。"""
        marker = ExecutionResult("worker_failed").end_marker()
        return cls("worker_failed", f"{marker}\n{reason}\n{_END_HINTS['worker_failed']}")

    @classmethod
    def output_budget(cls, budget_chars: int) -> int:
        """正文上限为 ``budget_chars`` 时命令输出能占的字符数：扣掉帧预留与读后变化提醒的预留。

        ``CommandOutput`` 按它决定何时落盘、头尾各留多少，:meth:`of_execution` 按它裁剪，两处同一个数。
        """
        return budget_chars - _RESULT_FRAME_RESERVE - _CHANGED_READS_NOTE_BUDGET

    def with_output_reads(
        self, command: str, cwd: Path, execution_context: ToolExecutionContext
    ) -> CommandConclusion:
        """按两条去路上模型各自看到的输出认出读取证据；会读候选文件，在作业线程里命令结束时调用。

        结论此时还不知道走哪条去路（转后台可能与结论到达同时发生），所以两份都算。输出部分在两条去路上
        逐字不变（前台只在正文前面加整行说明、给结局标记行加前缀），只有后台消息的转义
        （``BackgroundResultBody.shown_result``）会改写含消息标签的行，模型看到的已不是原文，必须按转义后的
        输出另算；转义没改动任何字符时两份相同，不重复读文件。
        """
        foreground = self._reads_in(self.output_pieces, command, cwd, execution_context)
        shown = tuple(BackgroundResultBody.shown_result(piece) for piece in self.output_pieces)
        background = (
            foreground
            if shown == self.output_pieces
            else self._reads_in(shown, command, cwd, execution_context)
        )
        return replace(self, reads=foreground, background_reads=background)

    def _reads_in(
        self,
        pieces: tuple[str, ...],
        command: str,
        cwd: Path,
        execution_context: ToolExecutionContext,
    ) -> ToolResultFacts | None:
        # 整理后的输出逐行带换行结尾：末尾那个换行不是一行空输出。
        outputs = [
            ShownCommandOutput(
                command=command,
                cwd=cwd,
                lines=tuple(piece.removesuffix("\n").split("\n")),
                complete=self.output_complete,
            )
            for piece in pieces
            if piece
        ]
        return TerminalOutputReads.facts(outputs, execution_context) if outputs else None

    def stopped(self, cause: StopCause) -> CommandConclusion:
        """结局是被停下时记上停止原因；其余结局（正常退出、超时、失败）原样返回。"""
        if self.end != "cancelled":
            return self
        return replace(self, stop_cause=cause)

    def held_in_foreground(self, seconds: float) -> CommandConclusion:
        """前台等了 ``seconds`` 才拿到结论：跑满门槛且命令自己结束时记上，让模型下次把这类命令放后台。

        调用当时模型不知道命令要跑多久，结果回来时才知道，所以提醒放在这里而不是提示词里。超时已有自己的
        结局提示、被停下已有停止说明，再加一句会打架，所以只认 ``exited`` / ``signaled``。转后台的结论不经
        前台返回，自然不带。
        """
        if seconds < LONG_FOREGROUND_S or self.end not in ("exited", "signaled"):
            return self
        return replace(self, held_s=seconds)

    def _model_text(self) -> str:
        """先说谁停的、或这条命令在前台占了多久，再接正文。

        加在前面而不是末尾：正文可能已按预算拼成「头 + 全文标记 + 尾」，末尾追加会被通用预算截第二次。
        """
        if self.stop_cause is not None:
            return f"{self.stop_cause.describe(StopPhase.PARTIAL)}\n{self.content}"
        if self.held_s is not None:
            note = (
                f"This ran {self.held_s:.0f}s in the foreground. For commands this long, set "
                "background=true if you have other work to do meanwhile."
            )
            return f"{note}\n{self.content}"
        return self.content

    def to_observation(self) -> ToolObservation:
        """前台拿到结论时的观察：观察状态只按结局映射，这是结局到状态的唯一一处。

        命令自己结束（含非零退出、被信号结束）为 ``success``，超时、启动失败与结果未知为 ``error``，被停下为
        ``cancelled``。展示数据保留执行器实际收集的输出，不从模型正文还原。读取证据不分状态都带上：超时或被
        停下的部分输出模型同样看到了。
        """
        name = TOOL_EXECUTE_TERMINAL
        text = self._model_text()
        if self.end == "cancelled":
            observation = tool_cancelled(name, reason=text)
        elif self.end == "timed_out" or self.end == "start_failed" or self.end == "worker_failed":
            observation = tool_error(name, text)
        else:
            observation = tool_success(name, text)
        observation.display_data = {**(self.display_data or {}), **(observation.display_data or {})}
        observation.facts = self.reads
        return observation

    def to_background_result(self, tool_call_id: str) -> BackgroundResultBody:
        """转到后台的结论回投给模型的消息体：占位终态与卡片提示按结局与停止原因推出（被停下的结论只来自
        单停，所以唤醒范围是 ``owed``，见 ``BackgroundResultBody.wake_scope``）。

        卡片终态展示随消息持久化：结论可能早于占位行写入就到（这时改不到行，并入时再写），进程内暂存又扛不住
        重启，所以只能跟着消息走。
        """
        cancelled = self.end == "cancelled"
        return BackgroundResultBody(
            tool_call_id=tool_call_id,
            tool_name=TOOL_EXECUTE_TERMINAL,
            # 与前台观察给模型的正文逐字相同：模型对同一条命令只认一种说法（工具结果构造器总会填 content）。
            tool_result=cast(str, self.to_observation().content),
            placeholder_display_data=self.display_data,
            placeholder_status="cancelled" if cancelled else "completed",
            placeholder_cancel_reason=self._cancel_reason() if cancelled else None,
            facts=self.background_reads,
            ended_at=datetime.now(UTC).isoformat(),
        )

    def _cancel_reason(self) -> str:
        if self.stop_cause in _CANCEL_REASONS:
            return _CANCEL_REASONS[self.stop_cause]
        return USER_CANCELLED_REASON

    @classmethod
    def _bounded_output(cls, summary: CommandOutputSummary, budget_chars: int) -> tuple[tuple[str, ...], str]:
        """模型看到的输出段与拼进正文的文本：没溢出时一整段；溢出时头、尾两段，正文为「头 + 截断标记 + 尾」。"""
        if not summary.overflowed:
            return (summary.model_head,), summary.model_head
        clipped = clip_head_tail(
            summary.model_head,
            summary.model_tail,
            total_chars=summary.model_total_chars,
            total_lines=summary.model_total_lines,
            location=summary.full_output_location,
            max_chars=cls.output_budget(budget_chars),
        )
        return (clipped.head, clipped.tail), clipped.text

    @staticmethod
    def _changed_reads_note(changed: Sequence[tuple[str, FileVersion | None]]) -> str:
        paths = [repr(path) for path, _ in changed[:_CHANGED_READS_LISTED]]
        more = len(changed) - len(paths)
        listed = ", ".join(paths) + (f", and {more} more" if more else "")
        note = (
            f"This command changed or removed files you read earlier: {listed}. "
            "Read them again with read_file before editing them."
        )
        return note[:_CHANGED_READS_NOTE_BUDGET]
