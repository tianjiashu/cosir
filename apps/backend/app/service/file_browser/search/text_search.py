"""全文查找使用分段解码；跨段保留查询长度的重叠区，不把整个大文件装入内存。"""

import re
import threading
from collections.abc import Iterator
from pathlib import Path
from typing import TypedDict

from app.common.text_encoding import TextEncoding
from app.service.file_browser.content.file_content import encoding_for_reading, read_segment


class TextMatch(TypedDict):
    offset: int
    snippet: str


class TextSearchBatch(TypedDict):
    matches: list[TextMatch]
    complete: bool


def search_text(
    path: Path,
    query: str,
    version: str,
    cancelled: threading.Event,
) -> Iterator[TextSearchBatch]:
    pattern = re.compile(re.escape(query), re.IGNORECASE)
    encoding = encoding_for_reading(path, version)
    offset = 0
    overlap = ""
    overlap_offset = 0
    while not cancelled.is_set():
        page = read_segment(path, offset, version, cancelled=cancelled)
        text = overlap + page.text
        base_offset = overlap_offset if overlap else offset + (len(encoding.bom) if offset == 0 else 0)
        matches: list[TextMatch] = []
        byte_offset, character_offset = base_offset, 0
        for match in pattern.finditer(text):
            if match.end() <= len(overlap):
                continue
            byte_offset += encoding.byte_length(text[character_offset : match.start()])
            character_offset = match.start()
            matches.append(
                {
                    "offset": byte_offset,
                    "snippet": TextEncoding.displayable(
                        text[max(0, match.start() - 40) : match.end() + 100]
                    ),
                }
            )
            if len(matches) >= 100:
                yield {"matches": matches, "complete": False}
                matches = []
                if cancelled.is_set():
                    return
        yield {"matches": matches, "complete": page.next_offset is None}
        if page.next_offset is None:
            return
        overlap = text[-(len(query) - 1) :] if len(query) > 1 else ""
        overlap_offset = page.next_offset - encoding.byte_length(overlap)
        offset = page.next_offset
