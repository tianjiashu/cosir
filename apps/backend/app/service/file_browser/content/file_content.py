"""有界文件探测与分段文本读取；读取版本变化向上报告，不拼接不同版本。"""

import os
import threading
from dataclasses import replace
from functools import lru_cache
from pathlib import Path
from typing import BinaryIO

from app.common.text_encoding import TextEncoding
from app.service.file_browser.content.file_classification import classify, system_preview
from app.service.file_browser.content.file_handle import regular_file
from app.service.file_browser.content.image_preview import image_size
from app.service.file_browser.file_models import FileConflictError, FileInfo, TextPage

TEXT_CHUNK_BYTES = 512 * 1024
FULL_TEXT_BYTES = 2 * 1024 * 1024


def version_of(stat: os.stat_result) -> str:
    return "-".join(
        format(value, "x")
        for value in (stat.st_dev, stat.st_ino, stat.st_size, stat.st_mtime_ns, stat.st_ctime_ns)
    )


@lru_cache(maxsize=64)
def encoding_of(path: Path, version: str) -> TextEncoding | None:
    """``path`` 在 ``version`` 这一版的编码；不是文本时为 None。

    同一版只识别一次：分段读取每一段都会来问。``version`` 只作缓存键，文件一变版本就变，旧结果不会再被问到。
    """
    with regular_file(path) as source:
        return TextEncoding.detect(source)


def encoding_for_reading(path: Path, version: str) -> TextEncoding:
    """读取时按哪种编码解：认不出是文本的按 UTF-8，显示乱码好过报错。"""
    return encoding_of(path, version) or TextEncoding("utf-8")


def inspect_file(path: Path, display_path: str) -> FileInfo:
    """读文件头得出元信息；``display_path`` 是界面看到的路径（工作区内为相对路径，本机为请求的绝对路径），原样回填。"""
    with regular_file(path) as source:
        stat = os.fstat(source.fileno())
        version = version_of(stat)
        kind, mime = classify(path, source.read(4096), encoding_of(path, version) is not None)
        size = image_size(source) if kind == "image" else None
    return FileInfo(
        display_path,
        path.name,
        stat.st_size,
        stat.st_mtime_ns,
        version,
        kind,
        mime,
        size[0] if size else None,
        size[1] if size else None,
        system_preview(path, kind),
    )


def read_text(
    path: Path,
    offset: int,
    version: str | None,
    tail: bool = False,
    *,
    before: int | None = None,
    cancelled: threading.Event | None = None,
) -> TextPage:
    """给界面看的一段文本（规则见 :func:`read_segment`）；坏字节显示为 U+FFFD。"""
    page = read_segment(path, offset, version, tail, before=before, cancelled=cancelled)
    return replace(page, text=TextEncoding.displayable(page.text))


def read_segment(
    path: Path,
    offset: int,
    version: str | None,
    tail: bool = False,
    *,
    before: int | None = None,
    cancelled: threading.Event | None = None,
) -> TextPage:
    """读一段原样文字（坏字节仍是代理项，查找据此换算字节位置；不含开头的 BOM）。

    游标是字节位置；增量解码保留跨块字符，从末尾或某处往回读时先对齐到字符边界。编码由文件内容决定
    （``TextEncoding``）；认不出是文本的文件按 UTF-8 读——用户点了「以文本方式查看」，显示乱码好过报错。
    """
    with regular_file(path) as source:
        stat_before = os.fstat(source.fileno())
        actual = version_of(stat_before)
        if version and actual != version:
            raise FileConflictError("文件已变化，请重新读取")
        encoding = encoding_for_reading(path, actual)
        size = stat_before.st_size
        read_end = size if before is None else before
        if read_end > size:
            raise ValueError("读取位置超出文件大小")
        backward = tail or before is not None
        start = max(0, read_end - TEXT_CHUNK_BYTES) if backward else offset
        if start > size:
            raise ValueError("读取位置超出文件大小")
        if backward and start:
            start = _character_boundary(source, encoding, start, cancelled)
            length = read_end - start
        else:
            chunk_size = FULL_TEXT_BYTES if size <= FULL_TEXT_BYTES else TEXT_CHUNK_BYTES
            length = min(chunk_size, read_end - start)
        source.seek(start)
        raw = source.read(length)
        decoder = encoding.decoder()
        text = decoder.decode(
            raw if start else raw.removeprefix(encoding.bom), final=start + len(raw) >= read_end
        )
        end = start + len(raw) - len(decoder.getstate()[0])
        if version_of(os.fstat(source.fileno())) != actual or version_of(path.stat()) != actual:
            raise FileConflictError("读取时文件发生变化，请重试")
    return TextPage(text, start, end if end < size else None, size, actual)


def _character_boundary(
    source: BinaryIO, encoding: TextEncoding, position: int, cancelled: threading.Event | None
) -> int:
    """``position`` 附近的字符边界。

    UTF 系列从字节就看得出来，往后挪不到一个字符；其余多字节编码从中间试解码可能「成功」却落在半个字符上，只能从开头
    增量解码到这里，退回半个字符——内存有界、可取消，绝不靠猜测吞字符。
    """
    if not encoding.self_synchronizing:
        source.seek(0)
        decoder = encoding.decoder()
        remaining = position
        while remaining:
            if cancelled is not None and cancelled.is_set():
                raise InterruptedError("文本请求已取消")
            prefix = source.read(min(TEXT_CHUNK_BYTES, remaining))
            if not prefix:
                raise FileConflictError("读取时文件发生变化，请重试")
            decoder.decode(prefix, final=False)
            remaining -= len(prefix)
        return position - len(decoder.getstate()[0])
    position += -position % encoding.unit
    source.seek(position)
    return position + encoding.continuation_length(source.read(4))
