"""文本文件用什么编码：全应用唯一的识别规则，界面的文件浏览与 Agent 的文件工具共用。

用户和模型都不能指定编码，认不准的代价是乱码或打不开而没有别的补救，所以宁可多看几眼：按内容识别，不按后缀、不按
系统语言。这里只管字节怎么解、怎么编；谁来读、读多少、文件变没变归调用方。
"""

import codecs
import re
from collections import Counter
from dataclasses import dataclass, replace
from itertools import pairwise
from typing import BinaryIO, ClassVar, Self

import chardet

# ``surrogateescape`` 记下的坏字节。
_ESCAPED_BYTE = re.compile("[\udc80-\udcff]")
# 正常文本里不会有的控制字符（制表、换行、换页除外）。
_CONTROL_CHARACTER = re.compile(r"[\x00-\x08\x0e-\x1f\x7f-\x9f]")
# 同上，按字节；彩色日志的 ESC 与退格不算，它们在文本里很常见。
_CONTROL_BYTE = re.compile(rb"[\x00-\x07\x0e-\x1a\x1c-\x1f\x7f]")
_CONTROL_BYTE_OR_ESCAPE = re.compile(rb"[\x00-\x08\x0e-\x1f\x7f]")
# 两种单字节编码里 C0 以上都是字母。
_HIGH_LETTER = re.compile(rb"[\xc0-\xff]")
_ASCII_LETTER = re.compile(rb"[A-Za-z]")
_NON_ASCII_BYTE = re.compile(rb"[\x80-\xff]")


@dataclass(frozen=True, slots=True)
class TextEncoding:
    """一种编码，以及分段读取它所需的性质。``codec`` 是 Python 编解码器名，``bom`` 是文件开头要跳过的标记。

    坏字节不让文件打不开：日志被截断、混进几个别的字节都很常见。ASCII 兼容的编码用 ``surrogateescape`` 把坏字节记成
    代理项，编码回去仍是原来的字节，查找据此算出准确的字节位置；UTF-16 / UTF-32 的坏单元换成等宽的 U+FFFD。给界面、
    给模型前一律经 :meth:`displayable`。
    """

    codec: str
    bom: bytes = b""

    _BOMS: ClassVar[tuple[tuple[bytes, str], ...]] = (
        # UTF-32-LE 的标记以 UTF-16-LE 的开头，必须先比。
        (codecs.BOM_UTF32_LE, "utf-32-le"),
        (codecs.BOM_UTF32_BE, "utf-32-be"),
        (codecs.BOM_UTF8, "utf-8"),
        (codecs.BOM_UTF16_LE, "utf-16-le"),
        (codecs.BOM_UTF16_BE, "utf-16-be"),
    )
    # 非 UTF 的候选：简体、繁体、日文、韩文、西欧、俄文。限定候选是准确率的前提：放开全部几十种编码，短文本会被猜成
    # 冷门编码。前四种一个字符占多个字节，且从中间看不出字符边界（见 :attr:`self_synchronizing`）。
    _MULTIBYTE: ClassVar[tuple[str, ...]] = ("gb18030", "big5hkscs", "cp932", "cp949")
    _LEGACY: ClassVar[tuple[str, ...]] = (*_MULTIBYTE, "cp1252", "cp1251")
    _SAMPLE_BYTES: ClassVar[int] = 64 * 1024
    # 一直是 ASCII 时往后找第一个非 ASCII 字节的上限：日志、数据导出常在很后面才出现中文。全程顺序读，1 GB 内很快。
    _SCAN_BYTES: ClassVar[int] = 1024 * 1024 * 1024
    # 样本里合法的多字节字符至少是坏字节的几倍才算「坏了几处的 UTF-8」：旧编码的文本偶尔凑出合法 UTF-8，但远到不了。
    _UTF8_GOOD_PER_BAD: ClassVar[int] = 4
    # 旧编码的样本里控制字符超过这个比例就是二进制：随机字节约占一成，文本几乎没有。
    _CONTROL_SHARE: ClassVar[float] = 0.01
    # 旧编码分几份投票（见 :meth:`_legacy`）。
    _VOTES: ClassVar[int] = 9

    @classmethod
    def detect(cls, source: BinaryIO) -> Self | None:
        """从 ``source`` 开头识别：标记 → 含 NUL 的只可能是没写标记的 UTF-16 → UTF-8（允许坏几处）→ 在旧编码里选。"""
        head = source.read(cls._SAMPLE_BYTES)
        for bom, codec in cls._BOMS:
            if head.startswith(bom):
                return cls(codec, bom)
        sample = cls._first_non_ascii(source, head)
        if b"\x00" in sample:
            return cls._unmarked_utf16(sample)
        if cls._is_utf8(sample):
            return cls("utf-8")
        return cls._legacy(sample)

    @classmethod
    def _legacy(cls, sample: bytes) -> Self | None:
        """旧编码：只拿含非 ASCII 的词，去掉重复的行，分成几份各自识别，多数说了算；控制字符太多的是二进制。

        - 只拿词、去重：日志多是英文与重复的行，整段交给识别库时中文占比太低，会被猜成西欧或俄文。保留整个词而不只留
          非 ASCII 字节，是因为西欧文字靠前后字母才认得出。
        - 分几份：一个坏字节就让真正的编码整段解不开、被排除，什么字节都收的西欧、俄文编码顺势胜出，整个文件成乱码；
          分份后坏字节只影响它所在的那一份。
        """
        if len(_CONTROL_BYTE.findall(sample)) > len(sample) * cls._CONTROL_SHARE:
            return None
        # 彩色日志里的 ESC 也会让识别库判成二进制，控制字符一律当空白。
        lines = list(
            dict.fromkeys(
                b" ".join(word for word in line.split() if not word.isascii())
                for line in _CONTROL_BYTE_OR_ESCAPE.sub(b" ", sample).splitlines()
                if not line.isascii()
            )
        )
        parts = min(cls._VOTES, len(lines))
        bounds = [len(lines) * index // parts for index in range(parts + 1)]
        votes = Counter(
            codec
            for start, end in pairwise(bounds)
            if (codec := cls._guess(b"\n".join(lines[start:end]), cls._LEGACY))
        )
        if not votes:
            return None
        [(winner, _)] = votes.most_common(1)
        return cls(winner if winner in cls._MULTIBYTE else cls._single_byte(b"\n".join(lines)))

    @staticmethod
    def _single_byte(words: bytes) -> str:
        """西欧还是俄文：两种编码什么字节都解得开，识别库只看字形搭配，几句法文就会认成俄文。

        看词的构成就分得清：俄文词全是非 ASCII 字母，西欧的词以 ASCII 字母为主、夹一两个带音标的。
        """
        accented = len(_HIGH_LETTER.findall(words))
        return "cp1251" if accented > len(_ASCII_LETTER.findall(words)) else "cp1252"

    @classmethod
    def _unmarked_utf16(cls, sample: bytes) -> Self | None:
        """没写标记的 UTF-16。二进制文件也含 NUL，识别库偶尔会认错，所以再要求整段解得开、没有控制字符，并且
        NUL 多半是 ASCII 字符的高位字节，而不是碰巧拼成了别的字（``一`` 的低位也是 00，所以只比多少）。"""
        codec = cls._guess(sample, ("utf-16-le", "utf-16-be"))
        if codec is None:
            return None
        try:
            text = codecs.getincrementaldecoder(codec)("strict").decode(sample)
        except UnicodeDecodeError:
            return None
        ascii_chars = sum(map(str.isascii, text))
        coincidental = sum(ord(char) & 0xFF == 0 for char in text)
        if _CONTROL_CHARACTER.search(text) or ascii_chars <= coincidental:
            return None
        return cls(codec)

    @staticmethod
    def _guess(sample: bytes, candidates: tuple[str, ...]) -> str | None:
        """在 ``candidates`` 里选最像的；都不像（多半是二进制）为 None。"""
        codec = chardet.detect(
            sample,
            include_encodings=candidates,
            # 一个都解不开时它给的是这个占位答案，不代表认出来了；配合分份投票，占位答案成不了多数。
            no_match_encoding=candidates[-1],
            prefer_superset=True,
            compat_names=False,
        )["encoding"]
        return codec if codec in candidates else None

    @classmethod
    def _first_non_ascii(cls, source: BinaryIO, head: bytes) -> bytes:
        """从第一个含非 ASCII 字节的块取样：ASCII 部分对每种编码都一样，看多少都分不出来。一直没有就返回 ``head``。"""
        if b"\x00" in head or not head.isascii():
            return head
        scanned = len(head)
        while scanned < cls._SCAN_BYTES and (chunk := source.read(1024 * 1024)):
            if not chunk.isascii():
                # 前面都是 ASCII，所以第一个非 ASCII 字节必是字符的开头，从它起取样不会切开字符。
                first = _NON_ASCII_BYTE.search(chunk)
                return (chunk[first.start() if first else 0 :] + source.read(cls._SAMPLE_BYTES))[
                    : cls._SAMPLE_BYTES
                ]
            scanned += len(chunk)
        return head

    @classmethod
    def _is_utf8(cls, sample: bytes) -> bool:
        # 样本取满说明后面还有，末尾切开的半个字符不算坏；没取满就是文件结尾，半个字符就是坏（``Terminé`` 的西欧编码）。
        final = len(sample) < cls._SAMPLE_BYTES
        utf8 = codecs.getincrementaldecoder("utf-8")
        try:
            # 绝大多数文件在这里就有结论；逐字数坏字节慢一个量级，搜索整个仓库时差得出来。
            utf8("strict").decode(sample, final=final)
            return True
        except UnicodeDecodeError:
            text = utf8("surrogateescape").decode(sample, final=final)
        bad = len(_ESCAPED_BYTE.findall(text))
        good = sum(char >= "\x80" for char in text) - bad
        return good >= cls._UTF8_GOOD_PER_BAD * bad

    @property
    def unit(self) -> int:
        """编码单元的字节数：游标只能落在它的整数倍上。"""
        return 4 if self.codec.startswith("utf-32") else 2 if self.codec.startswith("utf-16") else 1

    @property
    def self_synchronizing(self) -> bool:
        """从中间任一处起能否认出字符边界；不能的要从文件开头数过来。"""
        return self.codec not in self._MULTIBYTE

    def continuation_length(self, following: bytes) -> int:
        """对齐到编码单元后，``following`` 开头几个字节仍属于前一个字符（只用于 :attr:`self_synchronizing`）。"""
        if self.codec == "utf-8":
            tail = following[:3]
            return len(tail) - len(tail.lstrip(bytes(range(0x80, 0xC0))))
        if self.unit == 2 and len(following) >= 2:
            high = following[1] if self.codec == "utf-16-le" else following[0]
            return 2 if 0xDC <= high <= 0xDF else 0
        return 0

    def decoder(self) -> codecs.IncrementalDecoder:
        return codecs.getincrementaldecoder(self.codec)(self.errors)

    def decode(self, data: bytes) -> str:
        """整份内容的原样文字（坏字节是代理项），不含开头的标记。"""
        return data.removeprefix(self.bom).decode(self.codec, self.errors)

    def encode(self, text: str) -> bytes:
        """新写的文字按这种编码的字节，不含标记。

        异常:
            UnicodeEncodeError: 有这种编码存不下的字符（Big5 里的 ``✓``）；不用替代字符顶上，那是悄悄改内容。
        """
        return text.encode(self.codec)

    def of_content(self, data: bytes) -> Self:
        """同一种编码，标记按 ``data`` 此刻有没有来定：改过的内容可能删掉了开头的标记，或把文中的标记字符顶到开头。"""
        marker = next((bom for bom, codec in self._BOMS if codec == self.codec), b"")
        return replace(self, bom=marker if marker and data.startswith(marker) else b"")

    def byte_length(self, text: str) -> int:
        """``text``（:meth:`decoder` 解出的原样文字）在文件里占多少字节。"""
        return len(text.encode(self.codec, self.errors))

    @property
    def errors(self) -> str:
        """解码时遇到坏字节怎么办（见类说明）。"""
        return "surrogateescape" if self.unit == 1 else "replace"

    @staticmethod
    def displayable(text: str) -> str:
        """给界面与模型的文字：记成代理项的坏字节换成 U+FFFD，长度不变（代理项也不能写进 JSON）。"""
        return _ESCAPED_BYTE.sub("\N{REPLACEMENT CHARACTER}", text)
