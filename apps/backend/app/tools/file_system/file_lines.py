"""一个文件版本切成的行：全仓「文件第几行、共几行」的唯一规则，也是模型看到的文本与磁盘原文之间的唯一对应。

``read_file`` 的行号与页头、``search_content`` 的命中行号、终端输出里认出的读取（``reads_in_output``）
都交出 ``FileRead.lines`` / ``total_lines``，``FileKnowledge.has_read_whole`` 把它们拼起来判断是否见过全文。
切法不一致时同一版本会有两个总行数、行号也对不上，拼出的覆盖就是错的（曾经 ``search_content`` 只按
``\\n`` 切、``read_file`` 按通用换行切，含孤立 ``\\r`` 的文件两边行数不同），所以切法只在这里。

规则：按文件自己的编码解码（``TextEncoding`` 识别，认不出的不是文本）；``\\r\\n``、``\\r``、``\\n`` 都是行终止符
（Python 文本流的通用换行），行不含终止符；末尾的终止符不另起空行；第 1 行开头的 BOM 去掉。``\\v``、``\\f``、
``\\u2028`` 等不是换行（``str.splitlines`` 会把它们当换行，所以文件工具里不用它）。

模型看到的是 :attr:`FileLines.text`（行以 ``\\n`` 相连、没有 BOM），它照抄的 ``old_string`` 也是这个形状；
磁盘上的是字节（:attr:`FileLines.source`）。编辑在 ``text`` 上定位、在字节上替换（:meth:`FileLines.replaced`），命中
范围以外一个字节都不动：曾经 ``edit_file`` 读入时丢掉终止符、写回时按前 8 KB 猜一种行尾套到全文，只改一行却把孤立
``\\r``、CRLF / LF 混排统统改掉。把整篇文字重新编码写回也不行：日文编码里几百个字符有两种写法，没碰过的行会跟着变，
坏字节也回不去。

规则以逐行读取的形式提供（:meth:`FileLines.iterate`）：没有体积上限的使用方（``search_content``）要逐行检查
取消、超时与超长行，整读会让大文件读取期间无法取消、内存峰值翻倍；有上限的使用方用 :meth:`FileLines.read`。
"""

from __future__ import annotations

import io
import os
from bisect import bisect_right
from collections import Counter
from collections.abc import Iterator, Sequence
from dataclasses import dataclass, field, replace
from pathlib import Path
from typing import BinaryIO, ClassVar, TextIO

from app.common.text_encoding import TextEncoding
from app.tools.file_system.facts.file_version import FileVersion


class MergedLineBreaks(ValueError):
    """替换会让拼接处的孤立 ``\\r`` 与 ``\\n`` 并成一个换行（见 :meth:`FileLines.replaced`）。"""


class NotTextFile(ValueError):
    """内容认不出是哪种编码的文本（多半是二进制）。``version`` 是读到的那一版，读的过程中变了为 ``None``。"""

    def __init__(self, version: FileVersion | None = None) -> None:
        super().__init__("not a text file")
        self.version = version


class UnwritableText(ValueError):
    """新内容里有这个文件的编码存不下的字（``character``），写进去再读出来不是原来的字。"""

    def __init__(self, encoding: TextEncoding, character: str | None) -> None:
        super().__init__(f"{character!r} is not representable in {encoding.codec}")
        self.encoding = encoding
        self.character = character

    def for_model(self) -> str:
        """给模型的原因与下一步。不自动改成 UTF-8：别的程序可能只认原来的编码，换编码要用户同意。"""
        what = f"it has no {self.character!r}" if self.character else "some new text would not read back the same"
        return (
            f"the file is encoded in {self.encoding.codec} and {what}. Write it with other characters; "
            "converting the file to UTF-8 may break other programs that read it, so do that only if the user agrees."
        )


@dataclass(frozen=True)
class FileLines:
    """读到的行、各行原来的终止符、磁盘上的字节与它们的编码，以及所属的版本。

    ``version`` 为 ``None`` 表示这些行不对应磁盘上的任何版本：读的过程中文件变了，或者是由文字构造、
    尚未写盘的内容（:meth:`from_text`、:meth:`replaced`、:meth:`conformed`）。``endings`` 与 ``lines``
    一一对应，只有最后一行可能是空串（文件末尾没有换行）。``lines`` 给模型看，坏字节显示为 U+FFFD；``source`` 是完整
    原文（含开头的标记），写盘写的就是它。
    """

    version: FileVersion | None
    lines: tuple[str, ...]
    endings: tuple[str, ...]
    encoding: TextEncoding
    source: bytes = field(repr=False)

    # 模型写的内容以它开头表示要带 BOM。
    _marker: ClassVar[str] = "\N{ZERO WIDTH NO-BREAK SPACE}"

    @classmethod
    def read(cls, path: Path) -> FileLines:
        """读整个文件并切行；打开后取版本、读完再比，中途被改则 ``version`` 为 ``None``。

        不判断大小：调用方各有自己的上限与拒绝措辞。文件系统错误抛 ``OSError``，由调用方按各自语义收敛。

        异常:
            NotTextFile: 内容不是文本。
        """

        with path.open("rb") as file:
            version = FileVersion.from_stat(os.fstat(file.fileno()))
            source = file.read()
        encoding = TextEncoding.detect(io.BytesIO(source))
        lines = cls._parse(source, encoding) if encoding else None
        settled = version if FileVersion.of(path) == version else None
        if lines is None:
            raise NotTextFile(settled)
        return replace(lines, version=settled)

    @classmethod
    def from_text(cls, text: str) -> FileLines:
        """模型给的新文件内容（含原样的终止符与 BOM），用于还没写盘、没有原文可跟随的文件：一律 UTF-8。

        异常:
            UnwritableText: 有不成对的代理项，任何编码都写不下。
        """

        encoding = TextEncoding("utf-8")
        source = cls._encoded(text, encoding)
        return cls._parse(source, encoding.of_content(source))

    @classmethod
    def iterate(cls, file: BinaryIO) -> Iterator[str]:
        """从已打开、可定位的二进制流开头逐行读出（规则见模块说明，行不含终止符）；流由调用方打开与关闭。

        异常:
            NotTextFile: 内容不是文本，在读出第一行之前抛出。
        """

        encoding = TextEncoding.detect(file)
        if encoding is None:
            raise NotTextFile
        file.seek(len(encoding.bom))
        text = io.TextIOWrapper(file, encoding=encoding.codec, errors=encoding.errors, newline="")
        try:
            for line, _ in cls._split(text):
                yield TextEncoding.displayable(line)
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
        """把 :attr:`text` 上的若干 ``[start, end)`` 换成 ``replacement``，范围外的字节（终止符、BOM、坏字节）一个不动。

        ``spans`` 按位置升序、互不重叠（``text_match.locate_exact`` 的输出）。``replacement`` 是模型写的文字：
        按这个文件的编码写，其中的换行写成命中处所在行原来的终止符，混排文件里插进 LF 段的仍是 LF；那一行没有终止符
        （末行）时取全文最多的一种，全文没有换行时用 ``\\n``。命中范围映射回原文时，``text`` 里的一个 ``\\n`` 对应原文
        整个终止符（``\\r\\n`` 不会被拆开）。

        异常:
            UnwritableText: ``replacement`` 有这种编码存不下的字，或与相邻的字合成了别的字。
            MergedLineBreaks: 拼接处一个孤立的 ``\\r`` 紧接着一个 ``\\n``，重读时会并成一个 ``\\r\\n``，结果与
                模型在 ``text`` 上的替换对不上（少一行）。不改动范围外的字节就避免不了，所以拒绝，由调用方让
                模型把相邻的换行一并放进替换范围。
        """

        line_starts = self._text_line_starts()
        raw_starts = self._raw_line_starts()
        # 原样文字（坏字节是代理项）与显示文字逐字对应，据它把字符位置换算成字节位置。
        raw = self.encoding.decode(self.source)
        written: list[bytes] = []
        raw_pieces: list[str] = []
        expected: list[str] = []
        position = kept_from = len(self.encoding.bom)
        cursor = text_cursor = 0
        for start, end in spans:
            raw_start = self._raw_offset(start, line_starts, raw_starts)
            raw_end = self._raw_offset(end, line_starts, raw_starts)
            inserted = self._with_ending(replacement, self._ending_at(start, line_starts))
            kept_to = position + self.encoding.byte_length(raw[cursor:raw_start])
            position = kept_to + self.encoding.byte_length(raw[raw_start:raw_end])
            written += (self.source[kept_from:kept_to], self._encoded(inserted, self.encoding))
            raw_pieces += (raw[cursor:raw_start], inserted)
            expected += (self.text[text_cursor:start], replacement)
            kept_from, cursor, text_cursor = position, raw_end, end
        source = b"".join((self.source[: len(self.encoding.bom)], *written, self.source[kept_from:]))
        raw_pieces.append(raw[cursor:])
        expected.append(self.text[text_cursor:])
        if self.encoding.decode(source) != "".join(raw_pieces):
            raise UnwritableText(self.encoding, None)
        edited = self._parse(source, self.encoding.of_content(source))
        # 按显示比较（含 BOM）：文件中段的 U+FEFF 因前文被删而落到开头时，字节正是模型要的，只是读规则把它当
        # BOM 不显示，不算对不上。
        intended = "".join(expected).replace("\r\n", "\n").replace("\r", "\n")
        if edited._shown() != (self._marker if self.encoding.bom else "") + intended:
            raise MergedLineBreaks
        return edited

    def conformed(self, content: str) -> FileLines:
        """整份替换用的新内容，换成本版本的格式：编码与 BOM 跟随本版本，换行写成本版本出现最多的终止符。

        本版本没有换行时不改 ``content`` 的换行（没有可跟随的格式）；``content`` 里孤立的 ``\\r`` 是模型
        有意写的，原样保留。

        异常:
            UnwritableText: ``content`` 有这种编码存不下的字。
        """

        body = content.removeprefix(self._marker)
        ending = self.line_ending
        if ending is not None:
            body = self._with_ending(body, ending)
        source = self.encoding.bom + self._encoded(body, self.encoding)
        if self.encoding.decode(source) != body:
            raise UnwritableText(self.encoding, None)
        return self._parse(source, self.encoding)

    @staticmethod
    def _encoded(text: str, encoding: TextEncoding) -> bytes:
        try:
            return encoding.encode(text)
        except UnicodeEncodeError as exc:
            raise UnwritableText(encoding, text[exc.start]) from exc

    def _shown(self) -> str:
        return (self._marker if self.encoding.bom else "") + self.text

    def _text_line_starts(self) -> list[int]:
        starts: list[int] = []
        offset = 0
        for line in self.lines:
            starts.append(offset)
            offset += len(line) + 1
        return starts

    def _raw_line_starts(self) -> list[int]:
        starts: list[int] = []
        offset = 0
        for line, ending in zip(self.lines, self.endings):
            starts.append(offset)
            offset += len(line) + len(ending)
        return starts

    def _raw_offset(self, offset: int, line_starts: list[int], raw_starts: list[int]) -> int:
        """``text`` 上的位置在原样文字（不含 BOM）里的位置；落在某行换行之后（即下一行开头）时跨过整个原终止符。"""

        if not self.lines:
            return 0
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
    def _parse(cls, source: bytes, encoding: TextEncoding) -> FileLines:
        """``source`` 按 ``encoding`` 切成行；不对应磁盘版本，由 :meth:`read` 补上。"""

        shown = TextEncoding.displayable(encoding.decode(source))
        entries = tuple(cls._split(io.StringIO(shown, newline="")))
        return cls(
            version=None,
            lines=tuple(line for line, _ in entries),
            endings=tuple(ending for _, ending in entries),
            encoding=encoding,
            source=source,
        )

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
