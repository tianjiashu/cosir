"""从源码按「锚点」抽取代码片段：行号是文件里的真实行号，正文逐字，不手抄、不改写。

一个片段由若干段组成，每段用起止锚点定位（锚点是某一行里的一段原文，必须在文件里只出现一次，或在上一段之后
第一次出现）；段与段之间自动插入「省略 N 行」。高亮行同样用锚点指定。锚点找不到或有歧义时直接报错：源码变了，
页面不会悄悄讲错。

语法着色用标准库 ``tokenize``，整份文件一次切词，再按行取出。
"""

from __future__ import annotations

import html
import io
import keyword
import token
import tokenize
from dataclasses import dataclass, field
from functools import cache
from pathlib import Path

REPO = Path(__file__).resolve().parents[4]
BACKEND = REPO / "apps" / "backend" / "app"


class SnippetError(RuntimeError):
    pass


@cache
def _lines(rel: str) -> list[str]:
    return (BACKEND / rel).read_text(encoding="utf-8").splitlines()


@cache
def _highlighted(rel: str) -> list[str]:
    """整份文件着色后的逐行 HTML。"""
    src = (BACKEND / rel).read_text(encoding="utf-8")
    lines = src.splitlines()
    classes: list[list[str | None]] = [[None] * len(line) for line in lines]

    def mark(start: tuple[int, int], end: tuple[int, int], cls: str) -> None:
        (r1, c1), (r2, c2) = start, end
        for r in range(r1, r2 + 1):
            if r - 1 >= len(lines):
                break
            a = c1 if r == r1 else 0
            b = c2 if r == r2 else len(lines[r - 1])
            for c in range(a, min(b, len(lines[r - 1]))):
                classes[r - 1][c] = cls

    prev = None
    for tok in tokenize.generate_tokens(io.StringIO(src).readline):
        if tok.type == token.STRING or tok.type in (
            getattr(token, "FSTRING_START", -1), getattr(token, "FSTRING_MIDDLE", -1),
            getattr(token, "FSTRING_END", -1),
        ):
            mark(tok.start, tok.end, "s")
        elif tok.type == token.COMMENT:
            mark(tok.start, tok.end, "c")
        elif tok.type == token.NUMBER:
            mark(tok.start, tok.end, "n")
        elif tok.type == token.NAME:
            if keyword.iskeyword(tok.string) or tok.string in ("self", "cls"):
                mark(tok.start, tok.end, "k")
            elif prev is not None and prev.type == token.NAME and prev.string in ("def", "class"):
                mark(tok.start, tok.end, "f")
        elif tok.type == token.OP and tok.string == "@":
            mark(tok.start, tok.end, "k")
        if tok.type not in (token.NL, token.NEWLINE, token.INDENT, token.DEDENT):
            prev = tok

    out = []
    for line, cls in zip(lines, classes, strict=True):
        # 前导空格不着色，去缩进时才能直接切掉（多行字符串的续行也一样）。
        for c in range(len(line) - len(line.lstrip(" "))):
            cls[c] = None
        parts, buf, cur = [], "", None
        for ch, c in zip(line, cls, strict=True):
            if c != cur and buf:
                parts.append(f'<i class="{cur}">{html.escape(buf)}</i>' if cur else html.escape(buf))
                buf = ""
            cur = c
            buf += ch
        if buf:
            parts.append(f'<i class="{cur}">{html.escape(buf)}</i>' if cur else html.escape(buf))
        out.append("".join(parts))
    return out


def find(rel: str, anchor: str, after: int = 0) -> int:
    """锚点所在的行号（从 1 起）。``after`` 之后第一次出现；``after`` 为 0 时必须全文唯一。"""
    lines = _lines(rel)
    hits = [i + 1 for i, line in enumerate(lines) if anchor in line and i + 1 > after]
    if not hits:
        raise SnippetError(f"{rel}: 找不到锚点 {anchor!r}（after={after}）")
    if after == 0 and len(hits) > 1:
        raise SnippetError(f"{rel}: 锚点 {anchor!r} 出现 {len(hits)} 次：{hits}")
    return hits[0]


@dataclass
class Snippet:
    """``segments`` 是 (起锚点, 止锚点) 列表；止锚点为 int 时表示从起点数几行（含起点）。"""

    file: str
    segments: list[tuple[str, str | int]]
    hl: list[str] = field(default_factory=list)
    caption: str = ""

    def render(self) -> dict:
        lines = _lines(self.file)
        colored = _highlighted(self.file)
        ranges: list[tuple[int, int]] = []
        after = 0
        for start, end in self.segments:
            # 起锚点可写成 (锚点, 偏移)：锚点所在行再往前 / 往后几行（锚点那行本身不唯一时用）。
            offset = 0
            if isinstance(start, tuple):
                start, offset = start
            a = (find(self.file, start, after) if after else _first(self.file, start)) + offset
            b = a + end - 1 if isinstance(end, int) else find(self.file, end, a - 1)
            if b < a:
                raise SnippetError(f"{self.file}: 段 {start!r}..{end!r} 方向反了")
            ranges.append((a, b))
            after = b
        hl_lines: set[int] = set()
        for anchor in self.hl:
            hits = [n for a, b in ranges for n in range(a, b + 1) if anchor in lines[n - 1]]
            if not hits:
                raise SnippetError(f"{self.file}: 高亮锚点 {anchor!r} 不在片段里")
            hl_lines.update(hits)
        rows = []
        for i, (a, b) in enumerate(ranges):
            if i > 0:
                gap = a - ranges[i - 1][1] - 1
                if gap > 0:
                    rows.append({"gap": gap})
            for n in range(a, b + 1):
                rows.append({"n": n, "h": colored[n - 1], "hl": n in hl_lines})
        _dedent(rows, lines)
        return {
            "file": "apps/backend/app/" + self.file,
            "range": f"{ranges[0][0]}–{ranges[-1][1]}",
            "caption": self.caption,
            "rows": rows,
        }


def _first(rel: str, anchor: str) -> int:
    return find(rel, anchor, 0)


def _dedent(rows: list[dict], lines: list[str]) -> None:
    """去掉片段共同的缩进（只删前导空格，着色 HTML 的前导空格未被包进标签）。"""
    widths = [
        len(lines[r["n"] - 1]) - len(lines[r["n"] - 1].lstrip(" "))
        for r in rows if "n" in r and lines[r["n"] - 1].strip()
    ]
    cut = min(widths) if widths else 0
    for r in rows:
        if "n" in r and r["h"].startswith(" " * cut):
            r["h"] = r["h"][cut:]
        elif "n" in r:
            r["h"] = r["h"].lstrip(" ")


def S(file: str, *segments: tuple[str, str | int], hl: list[str] | tuple[str, ...] = (), caption: str = "") -> Snippet:
    return Snippet(file, list(segments), list(hl), caption)
