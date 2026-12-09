"""一个文件版本切成的行：全仓「文件第几行、共几行」的唯一规则，也是模型看到的文本与磁盘原文之间的唯一对应。

``read_file`` 的行号与页头、``search_content`` 的命中行号、终端输出里认出的读取（``reads_in_output``）
都交出 ``FileRead.lines`` / ``total_lines``，``FileKnowledge.has_read_whole`` 把它们拼起来判断是否见过全文。
切法不一致时同一版本会有两个总行数、行号也对不上，拼出的覆盖就是错的（曾经 ``search_content`` 只按
``\\n`` 切、``read_file`` 按通用换行切，含孤立 ``\\r`` 的文件两边行数不同），所以切法只在这里。

规则：UTF-8 解码；``\\r\\n``、``\\r``、``\\n`` 都是行终止符（Python 文本流的通用换行），行不含终止符；
末尾的终止符不另起空行；第 1 行开头的 BOM 去掉。``\\v``、``\\f``、``\\u2028`` 等不是换行（``str.splitlines``
会把它们当换行，所以文件工具里不用它）。

模型看到的是 :attr:`FileLines.text`（行以 ``\\n`` 相连、没有 BOM），它照抄的 ``old_string`` 也是这个形状；
磁盘原文还有每行原来的终止符与 BOM（:attr:`FileLines.endings`、:attr:`FileLines.bom`）。编辑只能在 ``text``
上定位、在原文上替换（:meth:`FileLines.replaced`）：曾经 ``edit_file`` 读入时丢掉终止符、写回时按前 8 KB
猜一种行尾套到全文，只改一行却把孤立 ``\\r``、CRLF / LF 混排统统改掉。

规则以逐行读取的形式提供（:meth:`FileLines.iterate`）：没有体积上限的使用方（``search_content``）要逐行检查
取消、超时与超长行，整读会让大文件读取期间无法取消、内存峰值翻倍；有上限的使用方用 :meth:`FileLines.read`。
"""

from __future__ import annotations

import io
import os
from bisect import bisect_right
from collections import Counter
from collections.abc import Iterator, Sequence
from dataclasses import dataclass, replace
from pathlib import Path
from typing import BinaryIO, ClassVar, Literal, TextIO

from app.tools.file_system.facts.file_version import FileVersion


class MergedLineBreaks(ValueError):
    """替换会让拼接处的孤立 ``\\r`` 与 ``\\n`` 并成一个换行（见 :meth:`FileLines.replaced`）。"""


@dataclass(frozen=True)
class FileLines:
    """读到的行、各行原来的终止符与 BOM，以及它们所属的版本。

    ``version`` 为 ``None`` 表示这些行不对应磁盘上的任何版本：读的过程中文件变了，或者是由文字构造、
    尚未写盘的内容（:meth:`from_text`、:meth:`replaced`、:meth:`conformed`）。``endings`` 与 ``lines``
    一一对应，只有最后一行可能是空串（文件末尾没有换行）。
    """

    version: FileVersion | None
    lines: tuple[str, ...]
    endings: tuple[str, ...]
    bom: bool

    utf8_bom: ClassVar[str] = "\ufeff"

    @classmethod
    def read(cls, path: Path, *, errors: Literal["strict", "replace"] = "strict") -> FileLines:
        """读整个文件并切行；打开后取版本、读完再比，中途被改则 ``version`` 为 ``None``。

        不判断大小、是否二进制：调用方各有自己的上限与拒绝措辞。``errors="replace"`` 只给读完再按版本判定、
        正文不拼进新内容的调用方（``write_file`` 取格式），免得文件在检查之后被换成别的编码时崩在解码上；
        替换过的内容不能再 :meth:`encoded` 写回。严格解码失败抛 ``UnicodeDecodeError``，文件系统错误抛
        ``OSError``，由调用方按各自语义收敛。
        """

        with path.open("rb") as file:
            version = FileVersion.from_stat(os.fstat(file.fileno()))
            text = io.TextIOWrapper(file, encoding="utf-8", errors=errors, newline="")
            try:
                lines = cls._collect(version, cls._split(text))
            finally:
                text.detach()
        return lines if FileVersion.of(path) == version else replace(lines, version=None)

    @classmethod
    def from_text(cls, text: str) -> FileLines:
        """按同一规则切一段原文（含原样的终止符与 BOM），用于还没写盘的内容。"""

        return cls._collect(None, cls._split(io.StringIO(text, newline="")))

    @classmethod
    def iterate(cls, file: BinaryIO) -> Iterator[str]:
        """从已打开的二进制流逐行读出（规则见模块说明，行不含终止符）；流由调用方打开与关闭，读到哪里就停在哪里。

        解码失败在读到那一行时抛 ``UnicodeDecodeError``。
        """

        text = io.TextIOWrapper(file, encoding="utf-8", errors="strict", newline="")
        try:
            for number, (line, _) in enumerate(cls._split(text), start=1):
                yield line.removeprefix(cls.utf8_bom) if number == 1 else line
        finally:
            # 包装器关闭时会连带关闭底层流；流归调用方，所以先解绑再丢弃包装器。
            text.detach()

    @property
    def text(self) -> str:
        """模型看到的全文：各行以 ``\\n`` 相连，原文末尾有终止符时以 ``\\n`` 结尾，没有 BOM。"""

        joined = "\n".join(self.lines)
        return joined + "\n" if self.endings and self.endings[-1] else joined

    @property
    def line_ending(self) -> str | None:
        """原文里出现最多的终止符；一个都没有时为 ``None``（没有可跟随的格式）。"""

        counts = Counter(ending for ending in self.endings if ending)
        return counts.most_common(1)[0][0] if counts else None

    def replaced(self, spans: Sequence[tuple[int, int]], replacement: str) -> FileLines:
        """把 :attr:`text` 上的若干 ``[start, end)`` 换成 ``replacement``，范围外的原文（终止符、BOM）一字不动。

        ``spans`` 按位置升序、互不重叠（``text_match.locate_exact`` 的输出）。``replacement`` 是模型写的文字：
        其中的换行写成命中处所在行原来的终止符，混排文件里插进 LF 段的仍是 LF；那一行没有终止符（末行）时
        取全文最多的一种，全文没有换行时用 ``\\n``。命中范围映射回原文时，``text`` 里的一个 ``\\n`` 对应原文
        整个终止符（``\\r\\n`` 不会被拆开）。

        异常:
            MergedLineBreaks: 拼接处一个孤立的 ``\\r`` 紧接着一个 ``\\n``，重读时会并成一个 ``\\r\\n``，结果与
                模型在 ``text`` 上的替换对不上（少一行）。不改动范围外的字节就避免不了，所以拒绝，由调用方让
                模型把相邻的换行一并放进替换范围。
        """

        line_starts = self._text_line_starts()
        raw_starts = self._raw_line_starts()
        original = self._raw()
        pieces: list[str] = []
        expected: list[str] = []
        cursor = 0
        text_cursor = 0
        for start, end in spans:
            raw_start = self._raw_offset(start, line_starts, raw_starts)
            pieces.append(original[cursor:raw_start])
            ending = self._ending_at(start, line_starts)
            pieces.append(self._with_ending(replacement, ending))
            cursor = self._raw_offset(end, line_starts, raw_starts)
            expected.append(self.text[text_cursor:start] + replacement)
            text_cursor = end
        pieces.append(original[cursor:])
        expected.append(self.text[text_cursor:])
        edited = FileLines.from_text("".join(pieces))
        # 按显示比较（含 BOM）：文件中段的 U+FEFF 因前文被删而落到开头时，字节正是模型要的，只是读规则把它当
        # BOM 不显示，不算对不上。
        intended = FileLines.from_text((self.utf8_bom if self.bom else "") + "".join(expected))
        if edited._shown() != intended._shown():
            raise MergedLineBreaks
        return edited

    def conformed(self, content: str) -> FileLines:
        """整份替换用的新内容，换成本版本的格式：BOM 跟随本版本，换行写成本版本出现最多的终止符。

        本版本没有换行时不改 ``content`` 的换行（没有可跟随的格式）；``content`` 里孤立的 ``\\r`` 是模型
        有意写的，原样保留。
        """

        body = content.removeprefix(self.utf8_bom)
        ending = self.line_ending
        if ending is not None:
            body = self._with_ending(body, ending)
        return FileLines.from_text(self.utf8_bom + body if self.bom else body)

    def encoded(self) -> bytes:
        """写盘用的字节：原文按 UTF-8 编码（含 BOM 与原样的终止符）。"""

        return self._raw().encode("utf-8")

    def _shown(self) -> str:
        return (self.utf8_bom if self.bom else "") + self.text

    def _raw(self) -> str:
        body = "".join(line + ending for line, ending in zip(self.lines, self.endings))
        return self.utf8_bom + body if self.bom else body

    def _text_line_starts(self) -> list[int]:
        starts: list[int] = []
        offset = 0
        for line in self.lines:
            starts.append(offset)
            offset += len(line) + 1
        return starts

    def _raw_line_starts(self) -> list[int]:
        starts: list[int] = []
        offset = len(self.utf8_bom) if self.bom else 0
        for line, ending in zip(self.lines, self.endings):
            starts.append(offset)
            offset += len(line) + len(ending)
        return starts

    def _raw_offset(self, offset: int, line_starts: list[int], raw_starts: list[int]) -> int:
        """``text`` 上的位置在原文里的位置；落在某行换行之后（即下一行开头）时跨过整个原终止符。"""

        if not self.lines:
            return len(self.utf8_bom) if self.bom else 0
        index = bisect_right(line_starts, offset) - 1
        column = offset - line_starts[index]
        line = self.lines[index]
        if column <= len(line):
            return raw_starts[index] + column
        return raw_starts[index] + len(line) + len(self.endings[index])

    def _ending_at(self, offset: int, line_starts: list[int]) -> str:
        if self.lines:
            ending = self.endings[bisect_right(line_starts, offset) - 1]
            if ending:
                return ending
        return self.line_ending or "\n"

    @staticmethod
    def _with_ending(text: str, ending: str) -> str:
        """模型写的换行（``\\n`` 或 ``\\r\\n``）统一写成 ``ending``；孤立的 ``\\r`` 原样保留。"""

        return text.replace("\r\n", "\n").replace("\n", ending)

    @classmethod
    def _collect(cls, version: FileVersion | None, entries: Iterator[tuple[str, str]]) -> FileLines:
        lines: list[str] = []
        endings: list[str] = []
        bom = False
        for line, ending in entries:
            if not lines and line.startswith(cls.utf8_bom):
                bom = True
                line = line[len(cls.utf8_bom) :]
            lines.append(line)
            endings.append(ending)
        return cls(version, tuple(lines), tuple(endings), bom)

    @staticmethod
    def _split(stream: TextIO) -> Iterator[tuple[str, str]]:
        """``newline=""`` 的文本流按通用换行切分、终止符原样留在行尾；这里把行与终止符分开。

        字节流（``TextIOWrapper``）与字符串（``StringIO``）都经这里，切法因此只有一份：跨缓冲区边界的
        ``\\r\\n`` 由 io 层保证不被拆开。
        """

        for raw in stream:
            if raw.endswith("\r\n"):
                yield raw[:-2], "\r\n"
            elif raw.endswith(("\n", "\r")):
                yield raw[:-1], raw[-1]
            else:
                yield raw, ""
