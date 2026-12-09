"""在模型可见的命令输出里认出文件原文，交出读取证据（``FileRead``）。

已读资格的含义不变：模型看到了某个文件版本的这些行（``knowledge``）。``read_file`` 与 ``search_content``
按路径和行号交出它；终端输出不带路径与行号，只能反过来核对：调用方按命令给出模型实际看到的输出段
（:class:`OutputSegment`）和命令里可能是路径的词，这里读出每个候选的当前版本，在这段输出里逐行比对。
判定只看内容，候选挑错了只会认不出，不会认错；命令运行期间文件变没变不重要，要紧的是模型看到的文本
就是这个版本的原文。

输入按命令分段而不是一整段文本：结局标记、提醒、提示符、别的命令的输出都不是这条命令打印的文件内容，
混进来就会和极短的文件巧合相等（曾把只含一个空行或 ``[exit_code=0]`` 的文件记成整读）。分段之后这些
文字根本进不了比对。

宁漏勿错，认不出就让模型再用 ``read_file``：

- 文件行与输出行逐字相等才算；只容忍行尾空白（终端整理输出时去掉了它）。含控制字符（制表符除外）的
  文件行不参与：终端会删掉或按 ``\\r``、退格改写它们，模型看到的不是原文。
- 段内连续相等至少 :attr:`ReadsInOutput.min_block_lines` 行才算；更短的文件只在某段输出是这条命令完整、
  未截断的输出且恰好就是整个文件时算整读（``cat VERSION``）：一两行的巧合在任何输出里都太容易出现。
- 对应关系有歧义的段不算：同一段输出对上文件两处（文件里有重复的块），模型只看到一份却会被记成见过
  两处，``has_read_whole`` 可能因此误判见过全文，之后的整文件覆盖会丢掉它没见过的内容；文件的同一段在
  一段输出里出现两次同样说不清看到的是哪一份。冲突时较长的段优先，等长冲突两段都不算
  （取舍见 :meth:`ReadsInOutput._blocks`）。
- 读候选的过程中文件变了，这个候选不算（``FileLines.read``）。

比对是旁路，开销按一次调用整体限额（:class:`_Budget`）：读候选文件的字节数与比对量，所有段、所有候选共用。
读文件、建位置表的开销与输出多长无关（``tail -f big.log`` 每次观察都只看几行，却要读整个日志），所以字节
也要计入。超出就放弃剩下的候选，宁可认不出也不拖住工具结果。被通用预算截断的结果由 ``knowledge`` 整体作废，这里不管。
"""

from __future__ import annotations

import re
from collections import Counter, defaultdict
from collections.abc import Sequence
from dataclasses import dataclass
from itertools import groupby
from pathlib import Path
from stat import S_ISREG
from typing import ClassVar

from app.common.config.logging.logger import log
from app.tools.file_system.facts.file_read import FileRead
from app.tools.file_system.facts.file_version import FileVersion
from app.tools.file_system.file_lines import FileLines
from app.tools.file_system.path_resolver import PathResolver


@dataclass(frozen=True)
class OutputSegment:
    """一条命令在模型面前的输出：逐行、已是模型最终看到的文本（转义、裁剪都已做过，不含行号前缀与表头）。

    ``complete`` 表示这就是该命令的全部输出且没有被截断：只有这时「整段输出恰好是某个小文件」才说明模型
    看全了它。``words`` 是命令原文里可能指向文件的词，相对的按 ``cwd`` 解析。
    """

    lines: tuple[str, ...]
    complete: bool
    words: tuple[str, ...]
    cwd: Path


@dataclass
class _Budget:
    """一次调用剩余的开销额度；用完的候选放弃并记日志。"""

    bytes: int
    comparisons: int

    def spend_bytes(self, path: Path, size: int) -> bool:
        if size > self.bytes:
            self._skip(path, "读候选文件超出这次调用的字节上限", {"bytes": size, "remaining": self.bytes})
            return False
        self.bytes -= size
        return True

    def spend_comparisons(self, path: Path, work: int) -> bool:
        if work > self.comparisons:
            self._skip(path, "输出比对超出这次调用的比对量上限", {"comparisons": work, "remaining": self.comparisons})
            return False
        self.comparisons -= work
        return True

    @staticmethod
    def _skip(path: Path, msg: str, data: dict[str, int]) -> None:
        log.info("output_reads_skipped", extra={"msg": msg, "data": {"path": str(path), **data}})


@dataclass(frozen=True)
class _Block:
    """一段连续相等：输出第 ``shown`` 行起、文件第 ``first`` 行起（都从 0 数）共 ``length`` 行。"""

    shown: int
    first: int
    length: int

    def cells(self) -> list[tuple[str, int]]:
        """占用的输出行与文件行；歧义按共用的格子判断。"""
        return [("shown", self.shown + k) for k in range(self.length)] + [
            ("line", self.first + k) for k in range(self.length)
        ]


class ReadsInOutput:
    """无状态的比对规则；读候选文件，不写任何文件，不抛异常。"""

    min_block_lines: ClassVar[int] = 3
    # 候选来自命令原文里的词：限量，避免一条带大量路径参数的命令让每次观察都去读一堆文件。
    max_candidates: ClassVar[int] = 8
    # 一次调用读候选文件的字节总数上限；与 ``read_file`` 的单文件体积上限同一个数（更大的文件 ``read_file``
    # 本身也读不了），读文件、解码、切行、建位置表的开销都随它线性。
    max_bytes: ClassVar[int] = 5_000_000
    # 一次调用的比对量上限：输出行与文件行的相等对数（见 :meth:`_runs`）。去歧义的开销不超过各段长度之和，
    # 而它又不超过相等对数，所以这一个数管住比对与去歧义。
    max_comparisons: ClassVar[int] = 1_000_000
    # 终端会删掉或改写的控制字符（Unicode ``Cc`` 类：C0、DEL、C1），制表符除外。C1 不能漏：U+0085 会被
    # ``rstrip`` 当空白去掉，U+009B 是 CSI。用正则而不是逐字符查 Unicode 类别：后者在大文件上是主要开销。
    _control: ClassVar[re.Pattern[str]] = re.compile("[\x00-\x08\x0a-\x1f\x7f-\x9f]")
    _binary_sample_bytes: ClassVar[int] = 4_096

    @classmethod
    def find(cls, segments: Sequence[OutputSegment], *, workspace_root: Path) -> tuple[FileRead, ...]:
        """在每段输出里认出它的候选文件，返回认出的读取（同一文件在几段里都认出就各记一条）。

        候选经 ``read_file`` 同一个读取入口解析（受保护路径、设备文件照样拒绝）；解析不了、不是普通文件、
        过大、二进制或不是 UTF-8 的静默跳过；一次调用里同一文件只读一次。
        """

        resolver = PathResolver(workspace_root)
        contents: dict[Path, tuple[FileVersion, tuple[str, ...]] | None] = {}
        budget = _Budget(bytes=cls.max_bytes, comparisons=cls.max_comparisons)
        reads: list[FileRead] = []
        for segment in segments:
            if not segment.lines:
                continue
            for path in cls._candidates(segment, resolver):
                if path not in contents:
                    contents[path] = cls._content(path, budget)
                content = contents[path]
                if content is None:
                    continue
                read = cls._read_of(path, *content, segment, budget)
                if read is not None:
                    reads.append(read)
        if reads:
            log.info(
                "output_reads_recognized",
                extra={
                    "msg": "在输出里认出文件原文",
                    "data": {
                        "reads": [
                            {"path": read.path, "whole": read.whole, "lines": read.lines} for read in reads
                        ]
                    },
                },
            )
        return tuple(reads)

    @classmethod
    def _candidates(cls, segment: OutputSegment, resolver: PathResolver) -> list[Path]:
        paths: list[Path] = []
        for word in segment.words:
            if len(paths) >= cls.max_candidates:
                break
            path = cls._candidate(word, segment.cwd, resolver)
            if path is not None and path not in paths:
                paths.append(path)
        return paths

    @staticmethod
    def _candidate(word: str, cwd: Path, resolver: PathResolver) -> Path | None:
        """一个词指向的普通文件；指不到就是 ``None``。

        ``~`` 开头的交给解析器展开（它的展开不抛错，``Path.expanduser`` 遇到不存在的用户会抛），其余相对
        路径按命令目录拼。词来自命令原文，什么写法都可能有：路径过长、目录进不去这类系统错误在这里就地
        收敛为「不是候选」，不能让认已读这条旁路把工具结果弄失败。
        """

        target = word if word.startswith("~") or Path(word).is_absolute() else str(cwd / word)
        resolved, _ = resolver.resolve_for_read(target)
        if resolved is None:
            return None
        try:
            return resolved if S_ISREG(resolved.stat().st_mode) else None
        except OSError:
            return None

    @classmethod
    def _content(cls, path: Path, budget: _Budget) -> tuple[FileVersion, tuple[str, ...]] | None:
        """候选的当前版本与各行；超出字节额度、二进制、不是 UTF-8、读的过程中变了或是空文件时为 ``None``。"""

        try:
            if not budget.spend_bytes(path, path.stat().st_size):
                return None
            with path.open("rb") as file:
                if b"\x00" in file.read(cls._binary_sample_bytes):
                    return None
            content = FileLines.read(path)
        except (OSError, UnicodeDecodeError):
            return None
        if content.version is None or not content.lines:
            return None
        return content.version, content.lines

    @classmethod
    def _read_of(
        cls,
        path: Path,
        version: FileVersion,
        lines: tuple[str, ...],
        segment: OutputSegment,
        budget: _Budget,
    ) -> FileRead | None:
        """这段输出里认出的读取；比对量记在 ``budget`` 上。"""

        total = len(lines)
        if total < cls.min_block_lines:
            if segment.complete and cls._shows_exactly(segment.lines, lines):
                return FileRead(path=str(path), version=version, whole=True, total_lines=total)
            return None
        positions = cls._positions(lines)
        work = sum(len(positions.get(text.rstrip(), ())) for text in segment.lines)
        if not budget.spend_comparisons(path, work):
            return None
        blocks = cls._blocks(cls._runs(segment.lines, positions))
        if not blocks:
            return None
        if any(block.first == 0 and block.length == total for block in blocks):
            return FileRead(path=str(path), version=version, whole=True, total_lines=total)
        spans = tuple(sorted((block.first + 1, block.first + block.length) for block in blocks))
        return FileRead(path=str(path), version=version, lines=spans, total_lines=total)

    @classmethod
    def _shows_exactly(cls, shown: Sequence[str], lines: Sequence[str]) -> bool:
        comparable = [cls._comparable(line) for line in lines]
        return len(shown) == len(lines) and all(
            expected is not None and text.rstrip() == expected
            for text, expected in zip(shown, comparable, strict=True)
        )

    @classmethod
    def _positions(cls, lines: Sequence[str]) -> dict[str, list[int]]:
        positions: dict[str, list[int]] = defaultdict(list)
        for index, line in enumerate(lines):
            comparable = cls._comparable(line)
            if comparable is not None:
                positions[comparable].append(index)
        return positions

    @classmethod
    def _runs(cls, shown: Sequence[str], positions: dict[str, list[int]]) -> list[_Block]:
        """够长的极大连续相等段（经典的最长公共子串递推，只记以每个位置结尾的长度）。

        工作量是每行输出在文件里的出现次数之和（调用方已按预算放行）；产出的段两两不共用「输出行-文件行」
        相等对，所以各段长度之和也不超过这个工作量。
        """

        runs: list[_Block] = []
        previous: dict[int, int] = {}
        for row, text in enumerate([*shown, None]):
            current = {} if text is None else {
                index: previous.get(index - 1, 0) + 1 for index in positions.get(text.rstrip(), ())
            }
            for index, length in previous.items():
                if current.get(index + 1) is None and length >= cls.min_block_lines:
                    runs.append(_Block(shown=row - length, first=index - length + 1, length=length))
            previous = current
        return runs

    @staticmethod
    def _blocks(runs: list[_Block]) -> list[_Block]:
        """对应关系没有歧义的段：与别的段不共用输出行，也不共用文件行。

        从长到短取段，与已取的段冲突的短段丢掉：代码里常有重复的几行（成串的 ``}``、空行），整段 ``cat``
        输出里它们也会在别处对上，若因此整段作废就几乎认不出真实代码。长段是这段输出最可能的来源，短段的
        另一处对应只是文本巧合，丢掉它只会少记、不会多记。与等长的段冲突则无从判断哪份才是模型看到的，
        两段都不算。

        用占用表而不是两两比较：每段只查、只记自己覆盖的格子，总开销是各段长度之和（不超过比对量上限）；
        两两比较在重复很多的日志上是平方级，曾让一个候选比对十几秒。
        """

        taken: set[tuple[str, int]] = set()
        accepted: list[_Block] = []
        ordered = sorted(runs, key=lambda block: -block.length)
        for _, group in groupby(ordered, key=lambda block: block.length):
            same_length = list(group)
            claims = Counter(cell for block in same_length for cell in block.cells())
            for block in same_length:
                cells = block.cells()
                if any(claims[cell] > 1 or cell in taken for cell in cells):
                    continue
                accepted.append(block)
                taken.update(cells)
        return accepted

    @classmethod
    def _comparable(cls, line: str) -> str | None:
        """文件行在终端里应显示成的样子；显示不忠实的行（含控制字符）返回 ``None``，不参与比对。"""

        return None if cls._control.search(line) else line.rstrip()

