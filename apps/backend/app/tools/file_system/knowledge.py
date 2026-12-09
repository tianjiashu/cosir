"""一次调用可用的文件读取证据：从 core 原样交还的事实里折叠。

已读资格只来自模型真正看到的内容：执行上下文带着本次请求模型可见的结果事实（上下文顺序，撤回、
分叉、重启后都与模型所见一致）与本批前面调用刚交出的事实。读取证据有两类来源，这里不区分：
``read_file`` / ``search_content`` 按路径与行号交出；终端输出逐字显示了文件当前行时由
``reads_in_output`` 按内容认出。本批刚读到的还没给模型看过，不算已读；刚写成的版本算（写入者知道
自己写了什么）。正文被通用预算截断过的结果，读取证据作废：行号已不是模型真实看到的内容。
"""

from __future__ import annotations

from collections.abc import Iterable
from pathlib import Path

from app.core.tool.schemas import ToolExecutionContext
from app.models.message_context.message_metadata.tool_message_metadata import ToolResultFacts
from app.tools.file_system.facts.file_facts import FileFacts
from app.tools.file_system.facts.file_mutation import FileMutation
from app.tools.file_system.facts.file_read import FileRead
from app.tools.file_system.facts.file_version import FileVersion
from app.tools.file_system.write_attribution import write_attribution


class FileKnowledge:
    """读取证据与每个路径最近一次读到或自己写成的版本（读后变更通知的比对起点）。"""

    def __init__(self) -> None:
        self._reads: dict[FileVersion, list[FileRead]] = {}
        self._latest: dict[str, FileVersion] = {}

    @classmethod
    def of(cls, context: ToolExecutionContext) -> FileKnowledge:
        return cls.from_facts(context.visible_facts, batch=context.batch_facts)

    @classmethod
    def from_facts(
        cls, visible: Iterable[ToolResultFacts], *, batch: Iterable[ToolResultFacts] = ()
    ) -> FileKnowledge:
        knowledge = cls()
        for facts in visible:
            knowledge._observe(facts, include_reads=not facts.content_truncated)
        for facts in batch:
            knowledge._observe(facts, include_reads=False)
        return knowledge

    def _observe(self, result: ToolResultFacts, *, include_reads: bool) -> None:
        if result.file_facts is None:
            return
        facts = FileFacts.of_payload(result.file_facts)
        for mutation in facts.mutations:
            self._advance(mutation)
        if include_reads:
            for read in facts.reads:
                self._reads.setdefault(read.version, []).append(read)
                self._latest[read.path] = read.version

    def _advance(self, mutation: FileMutation) -> None:
        if mutation.after is None:
            return
        whole = mutation.whole
        if not whole:
            if mutation.before is None or not self.has_read(mutation.before):
                return
            whole = self.has_read_whole(mutation.before)
        self._reads.setdefault(mutation.after, []).append(
            FileRead(path=mutation.path, version=mutation.after, whole=whole)
        )
        self._latest[mutation.path] = mutation.after

    def has_read(self, version: FileVersion) -> bool:
        return version in self._reads

    def has_read_whole(self, version: FileVersion) -> bool:
        reads = self._reads.get(version, ())
        if any(read.whole for read in reads):
            return True
        total = next((read.total_lines for read in reads if read.total_lines is not None), None)
        if total is None:
            return False
        covered = 0
        for first, last in sorted(span for read in reads for span in read.lines):
            if first > covered + 1:
                return False
            covered = max(covered, last)
        return covered >= total

    def previous(self, path: Path, version: FileVersion) -> bool:
        return any(
            read.version.identity == version.identity or read.path == str(path)
            for reads in self._reads.values()
            for read in reads
        )

    def latest_reads(self) -> dict[str, FileVersion]:
        return dict(self._latest)

    def stale(self) -> list[tuple[str, FileVersion | None]]:
        """读过、但磁盘上已不是最近读到（或自己写成）的那一版的文件，按路径排序；删除或移走为 ``None``。

        会读盘（每个路径 stat 一次）。读后变更通知的比较规则。
        """
        return [(path, current) for path, current in self.on_disk().items() if current != self._latest[path]]

    def on_disk(self) -> dict[str, FileVersion | None]:
        """每个读过的路径此刻在磁盘上的版本，按路径排序；删除或移走为 ``None``。会读盘（每个路径 stat 一次）。

        终端命令启动前记下它作为基线（:meth:`changed_by_command`）：命令只该为它运行期间发生的变化负责。
        """
        return {path: FileVersion.of(Path(path)) for path in sorted(self._latest)}

    @staticmethod
    def changed_by_command(
        session_id: int, baseline: dict[str, FileVersion | None]
    ) -> list[tuple[str, FileVersion | None]]:
        """终端命令结束时核对它运行期间变了的读过的文件（按路径排序；删除或移走为 ``None``），并以「命令期间
        观察到」登记写入者，别的会话的读后变更通知据此写明修改者。会读盘（每个路径 stat 一次，不扫描工作区）。

        比对起点是命令启动那一刻的磁盘版本（:meth:`on_disk`），不是最近读到的版本：否则启动前用户或别的
        进程的改动也会被说成「这条命令改的」并登记成本会话写的，之后的读后通知就跳过它、不再说出真正的修改者。
        命令期间别的进程的写入仍会算进来，所以登记为 ``by_command``（措辞是「很可能」）。核对到变化本身不建立
        已读资格（模型没看到新内容）：要改这些文件得重新读到当前版本，``read_file`` 或逐字显示了当前行的终端输出。
        """
        changed = []
        for path, before in baseline.items():
            current = FileVersion.of(Path(path))
            if current != before:
                changed.append((path, current))
        if changed:
            write_attribution.record_command(session_id, changed)
        return changed
