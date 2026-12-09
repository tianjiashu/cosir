"""终端输出交出的已读证据：三个出口（前台结论、后台回投、``terminal_read`` / ``terminal_write`` 的观察）共用。

各出口按命令交出模型最终看到的那条命令的输出（``ShownCommandOutput``），不交整段正文：结局标记、
提醒、提示符、别的命令的输出都不是这条命令打印的文件内容，混进比对会和极短的文件巧合相等。候选路径取自
命令原文（``CommandPathWords``），认不认得出全由内容比对裁决（``ReadsInOutput``）。结果作为普通文件事实交给
core，``FileKnowledge`` 照常从模型可见的行里折叠，撤回、分叉、重启与 ``read_file`` 的读取同一套规则。
"""

from __future__ import annotations

from collections.abc import Iterable
from pathlib import Path

from app.core.tool.schemas import ToolExecutionContext
from app.models.message_context.message_metadata.tool_message_metadata import ToolResultFacts
from app.tools.file_system.facts.file_facts import FileFacts
from app.tools.file_system.reads_in_output import OutputSegment, ReadsInOutput
from app.tools.shell.command_path_words import CommandPathWords
from app.tools.terminal_runtime.observation.shown_command_output import ShownCommandOutput


class TerminalOutputReads:
    """无状态；会读候选文件（一次调用里每个至多一次），不写文件，不抛异常。"""

    @staticmethod
    def facts(
        outputs: Iterable[ShownCommandOutput], execution_context: ToolExecutionContext
    ) -> ToolResultFacts | None:
        """没认出任何文件时返回 ``None``。"""

        segments = [
            OutputSegment(
                lines=output.lines,
                complete=output.complete,
                words=CommandPathWords.of(output.command),
                cwd=output.cwd,
            )
            for output in outputs
        ]
        reads = ReadsInOutput.find(segments, workspace_root=Path(execution_context.workspace_root))
        if not reads:
            return None
        return FileFacts(reads=tuple(dict.fromkeys(reads))).as_result(execution_context)
