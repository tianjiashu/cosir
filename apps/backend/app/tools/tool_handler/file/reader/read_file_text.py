"""``read_file`` 的文本读取：按页读出带行号的文本。

分页由这里按字符预算完成，预算低于这次调用的正文上限（``ToolExecutionContext.output_budget_chars``）：通用的
``ToolOutputBudget`` 超限时保留头尾、挖掉中段，对文件内容来说会让模型丢失中间几十行且不知道丢了
什么；这里则在整行边界停下并给出下一段的 offset。每页都带 ``lines a-b of N`` 页头与
``[end of file]`` / 续读 offset 页尾，模型不必再去 ``wc -l``。

路径解析、文件是否存在、是不是图片都由入口 ``ReadFileTool`` 判定；这里只接已确认存在的普通文件。
"""

from pathlib import Path
from typing import ClassVar

from app.core.tool.results.tool_error import os_error_message
from app.tools.tool_handler.file.numbered_line import render_line
from app.tools.tool_models.text_read_result import TextReadResult


class TextPageReader:
    """只读文件系统，不写入任何文件；失败以 ``TextReadResult.error`` 返回，不向上抛。"""

    binary_extensions: ClassVar[set[str]] = {
        ".7z",
        ".avi",
        ".bin",
        ".class",
        ".dll",
        ".doc",
        ".docx",
        ".exe",
        ".jar",
        ".mov",
        ".mp3",
        ".mp4",
        ".pdf",
        ".ppt",
        ".pptx",
        ".pyc",
        ".rar",
        ".so",
        ".tar",
        ".xls",
        ".xlsx",
        ".zip",
    }

    max_limit = 2_000
    # 页头与页尾占用的字符预留；正文行预算 = 这次调用的正文上限 - 预留，保证整条结果不会再被
    # ``ToolOutputBudget`` 中段截断。
    page_frame_reserve = 200
    max_line_chars = 2_000
    binary_sample_bytes = 4_096
    utf8_bom = "\ufeff"
    # 单文件体积硬上限：超过此值的文件一律禁止读取，分页也不放行。
    max_file_bytes = 5_000_000

    def normalize_pagination(self, offset: int, limit: int) -> tuple[int, int]:
        """归一化分页参数，保证 offset/limit 落在安全范围内。

        参数:
            offset: 期望开始读取的 1 基行号。
            limit: 期望读取的最大行数。

        返回:
            ``(normalized_offset, normalized_limit)``。

        异常:
            ``ValueError``: 当传入对象无法转成整数时可能抛出；正常入口会先经过 Pydantic 校验。

        副作用:
            无。
        """

        normalized_offset = max(1, int(offset))
        normalized_limit = max(1, min(int(limit), self.max_limit))
        return normalized_offset, normalized_limit

    @classmethod
    def content_chars(cls, budget_chars: int) -> int:
        """正文上限为 ``budget_chars`` 时一页行文本能占的字符数（扣掉页头页尾）。"""
        return budget_chars - cls.page_frame_reserve

    def read_page(
        self, path: Path, offset: int, limit: int, *, budget_chars: int
    ) -> TextReadResult:
        """按页读取文本文件，并返回带行号的内容。

        参数:
            path: 已经过安全解析、确认存在的普通文件路径。
            offset: 从第几行开始读取，1 表示第一行。
            limit: 最多读取多少行。
            budget_chars: 这次调用的正文上限（``ToolExecutionContext.output_budget_chars``）。

        返回:
            ``TextReadResult``。成功时 ``content`` 为带页头页尾的行号文本（格式见
            ``_page_content``）；失败（超过 5MB 体积上限、二进制或编码错误）时 ``error`` 非空。
            本页在 ``limit`` 行或字符预算（:meth:`content_chars`）
            先到者处停下，只有后者记为 ``truncated``。

        异常:
            不主动向上抛出文件系统异常。读取失败时 ``error`` 同时给出错误事实与修正建议。

        副作用:
            只读文件系统，不写入任何文件。
        """

        max_content_chars = self.content_chars(budget_chars)
        file_size = self._safe_file_size(path)
        if file_size > self.max_file_bytes:
            return TextReadResult(
                file_size=file_size,
                error=(
                    f"File is too large to read: {file_size} bytes "
                    f"exceeds the {self.max_file_bytes} byte limit. "
                    "read_file cannot open files larger than 5 MB, even with "
                    "pagination. Use search_content with a known text pattern to "
                    "locate matching lines, or "
                    "read a smaller exported or sampled copy of the file."
                ),
            )

        if self._is_likely_binary(path):
            return TextReadResult(
                file_size=self._safe_file_size(path),
                error=(
                    "Binary file cannot be displayed as text (detected by extension or NUL "
                    "bytes). read_file reads text files and images (JPEG, PNG, GIF, WebP, plus "
                    "BMP, TIFF, ICO and MPO, which are converted); formats Pillow cannot decode, "
                    "such as HEIC or AVIF, must be converted first."
                ),
            )

        offset, limit = self.normalize_pagination(offset, limit)
        selected: list[tuple[int, str]] = []
        next_offset = None
        end_line = None
        truncated = False
        total_lines = 0
        current_chars = 0
        try:
            with path.open("r", encoding="utf-8", errors="strict") as file:
                # 整文件扫到底：页头要报文件总行数，而文件已限制在 5 MB 内，多扫一遍的代价
                # 远小于模型另起一次调用去数行数。本页选够之后只计数、不再渲染。
                for line_number, raw_line in enumerate(file, start=1):
                    total_lines = line_number
                    if line_number < offset or next_offset is not None:
                        continue
                    if len(selected) >= limit:
                        next_offset = line_number
                        continue

                    line = raw_line.rstrip("\r\n")
                    if line_number == 1 and line.startswith(self.utf8_bom):
                        line = line[len(self.utf8_bom) :]

                    rendered = self._render_line(line_number, line)
                    addition = len(rendered) + (1 if selected else 0)
                    if current_chars + addition > max_content_chars:
                        next_offset = line_number
                        truncated = True
                        continue

                    selected.append((line_number, line))
                    end_line = line_number
                    current_chars += addition
        except UnicodeDecodeError:
            return TextReadResult(
                error=(
                    "File is not valid UTF-8 and cannot be read as text. It may use a "
                    "different encoding (e.g. GBK on Windows) or be a binary file. "
                    "Re-save it as UTF-8, or use a tool that supports its encoding."
                ),
            )
        except OSError as exc:
            return TextReadResult(
                error=os_error_message(exc, "read the file"),
            )

        return TextReadResult(
            content=self._page_content(
                selected,
                offset=offset,
                total_lines=total_lines,
                next_offset=next_offset,
                truncated=truncated,
            ),
            total_lines=total_lines,
            line_range=(selected[0][0], selected[-1][0]) if selected else None,
            file_size=self._safe_file_size(path),
            next_offset=next_offset,
            end_line=end_line,
            truncated=truncated,
        )

    def _page_content(
        self,
        selected: list[tuple[int, str]],
        *,
        offset: int,
        total_lines: int,
        next_offset: int | None,
        truncated: bool,
    ) -> str:
        """组装一页的模型可见文本：页头 ``[lines a-b of N]``、带行号正文、页尾。

        页尾只有两种：``[end of file]`` 或下一段的 offset（因字符预算停下时注明原因，模型据此
        知道本页没到 ``limit`` 不是文件短）。空文件与 offset 越界各给一行事实代替正文，避免
        空字符串让模型分不清「文件空」与「读漏了」。
        """

        if total_lines == 0:
            return "[empty file]\n[end of file]"
        if not selected:
            return (
                f"[offset {offset} is past the end: the file has {total_lines} lines]\n"
                "[end of file]"
            )
        first, _ = selected[0]
        last, _ = selected[-1]
        header = f"[lines {first}-{last} of {total_lines}]"
        if next_offset is None:
            footer = "[end of file]"
        elif truncated:
            footer = f"[stopped at the character budget; continue with offset={next_offset}]"
        else:
            footer = f"[continue with offset={next_offset}]"
        return f"{header}\n{self._line_numbered_content(selected)}\n{footer}"

    def _is_likely_binary(self, path: Path) -> bool:
        """判断文件是否像二进制文件。

        参数:
            path: 待检测文件路径。

        返回:
            True 表示应拒绝按文本展示；False 表示可以尝试按 UTF-8 文本读取。

        异常:
            不向上抛出。采样失败时返回 False，让真正读取阶段给出更准确错误。

        副作用:
            只读取文件开头少量字节。
        """

        if path.suffix.lower() in self.binary_extensions:
            return True
        try:
            with path.open("rb") as file:
                sample = file.read(self.binary_sample_bytes)
        except OSError:
            return False
        return b"\x00" in sample

    def _line_numbered_content(self, lines: list[tuple[int, str]]) -> str:
        """把多行文本渲染成带行号的工具输出。

        参数:
            lines: ``(line_number, line_text)`` 元组列表。

        返回:
            形如 ``12→print('hello')`` 的多行字符串（格式见 ``numbered_line``）。

        异常:
            无。

        副作用:
            无。
        """

        return "\n".join(self._render_line(line_number, line) for line_number, line in lines)

    def _render_line(self, line_number: int, line: str) -> str:
        """渲染单行文本，并在过长时截断单行内容。

        参数:
            line_number: 原始文件中的行号。
            line: 原始行文本，不包含换行符。

        返回:
            带行号前缀的单行字符串。

        异常:
            无。

        副作用:
            无。
        """

        if len(line) > self.max_line_chars:
            shown = f"first {self.max_line_chars} of {len(line)} chars shown"
            line = f"{line[:self.max_line_chars]}... [line truncated: {shown}]"
        return render_line(line_number, line)

    def _safe_file_size(self, path: Path) -> int:
        """返回文件大小；读取失败时降级为 0。

        参数:
            path: 目标文件路径。

        返回:
            文件字节大小；stat 失败时返回 0。

        异常:
            不向上抛出。

        副作用:
            无。
        """

        try:
            return path.stat().st_size
        except OSError:
            return 0
