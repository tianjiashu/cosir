"""画图用的 SVG 小工具：方框、箭头、泳道、状态条。

每个图元包在 ``<g class="el ...">`` 里，带分步属性，页面脚本按当前步决定它亮、暗、淡出还是隐藏：

- ``show``：从第几步起出现（之前淡出，看得见轮廓、不抢眼）；
- ``hl``：在哪几步高亮；
- ``only``：只在这几步出现（替代情形，比如「用户没回答、直接发了新消息」）；
- ``hide``：从第几步起隐藏；
- ``skip``：这几步隐藏（被同位置的替代情形顶掉）。

第 0 步是「全貌」：除 ``only`` 之外的图元都正常显示。箭头头部画成多边形而不用 marker，颜色随 CSS 一起变。
"""

from __future__ import annotations

import html
import math
from collections.abc import Iterable


def _steps(v: Iterable[int] | int | None) -> str:
    if v is None:
        return ""
    if isinstance(v, int):
        v = [v]
    return ",".join(str(i) for i in v)


def attrs(show: int | None = None, hl: Iterable[int] | int | None = None,
          only: Iterable[int] | int | None = None, hide: int | None = None,
          skip: Iterable[int] | int | None = None) -> str:
    a = []
    if show:
        a.append(f'data-show="{show}"')
    if hl is not None and _steps(hl):
        a.append(f'data-hl="{_steps(hl)}"')
    if only is not None:
        a.append(f'data-only="{_steps(only)}"')
    if hide:
        a.append(f'data-hide="{hide}"')
    if skip is not None:
        a.append(f'data-skip="{_steps(skip)}"')
    return " ".join(a)


def esc(s: str) -> str:
    return html.escape(s, quote=True)


def g(inner: str, cls: str = "", **step) -> str:
    return f'<g class="el {cls}" {attrs(**step)}>{inner}</g>'


def text(x: float, y: float, s: str, cls: str = "", anchor: str = "middle", size: float | None = None,
         weight: str | None = None) -> str:
    """多行文字用 ``\\n`` 分隔，按行距 1.25 排开、整体以 y 为第一行基线。"""
    lines = s.split("\n")
    style = []
    if size:
        style.append(f"font-size:{size}px")
    if weight:
        style.append(f"font-weight:{weight}")
    st = f' style="{";".join(style)}"' if style else ""
    fs = size or 15
    out = []
    for i, line in enumerate(lines):
        out.append(f'<text x="{x:.1f}" y="{y + i * fs * 1.28:.1f}" text-anchor="{anchor}" class="{cls}"{st}>{esc(line)}</text>')
    return "".join(out)


def box(x: float, y: float, w: float, h: float, label: str = "", cls: str = "", sub: str = "",
        size: float = 15, rx: float = 8, **step) -> str:
    """圆角方框，文字居中；``sub`` 是第二层小字。"""
    lines = label.split("\n") if label else []
    n = len(lines) + (len(sub.split("\n")) if sub else 0)
    total = len(lines) * size * 1.28 + (len(sub.split("\n")) * 12.5 * 1.3 if sub else 0)
    y0 = y + h / 2 - total / 2 + size * 0.9
    inner = f'<rect x="{x}" y="{y}" width="{w}" height="{h}" rx="{rx}" class="shape"/>'
    if lines:
        inner += text(x + w / 2, y0, label, "t", size=size)
    if sub:
        inner += text(x + w / 2, y0 + len(lines) * size * 1.28 + 1, sub, "sub", size=12.5)
    del n
    return g(inner, f"box {cls}", **step)


def diamond(cx: float, cy: float, w: float, h: float, label: str, cls: str = "", size: float = 14, **step) -> str:
    pts = f"{cx},{cy - h / 2} {cx + w / 2},{cy} {cx},{cy + h / 2} {cx - w / 2},{cy}"
    lines = label.split("\n")
    y0 = cy - (len(lines) - 1) * size * 0.64 + size * 0.35
    return g(f'<polygon points="{pts}" class="shape"/>' + text(cx, y0, label, "t", size=size), f"box {cls}", **step)


def _head(x1: float, y1: float, x2: float, y2: float, size: float = 9) -> str:
    ang = math.atan2(y2 - y1, x2 - x1)
    p1 = (x2 - size * math.cos(ang - 0.42), y2 - size * math.sin(ang - 0.42))
    p2 = (x2 - size * math.cos(ang + 0.42), y2 - size * math.sin(ang + 0.42))
    return f'<polygon class="head" points="{x2:.1f},{y2:.1f} {p1[0]:.1f},{p1[1]:.1f} {p2[0]:.1f},{p2[1]:.1f}"/>'


def arrow(points: list[tuple[float, float]], label: str = "", cls: str = "", lx: float | None = None,
          ly: float | None = None, anchor: str = "middle", size: float = 13.5, dashed: bool = False,
          bg: bool = True, **step) -> str:
    """折线箭头，最后一段带箭头；``label`` 默认放在第一段中点上方。"""
    d = "M" + " L".join(f"{x:.1f},{y:.1f}" for x, y in points)
    dash = ' stroke-dasharray="6 5"' if dashed else ""
    inner = f'<path d="{d}" class="line"{dash}/>' + _head(*points[-2], *points[-1])
    if label:
        if lx is None or ly is None:
            (ax, ay), (bx, by) = points[0], points[1]
            lx, ly = (ax + bx) / 2, (ay + by) / 2 - 7
        inner += _label(lx, ly, label, anchor, size, bg)
    return g(inner, f"arrow {cls}", **step)


def _label(x: float, y: float, s: str, anchor: str, size: float, bg: bool) -> str:
    lines = s.split("\n")
    # 文字底衬：估算宽度（中文按 1 em，其余按 0.56 em）。
    def width(t: str) -> float:
        return sum(size if ord(c) > 0x2E80 else size * 0.56 for c in t)

    w = max(width(t) for t in lines) + 8
    h = len(lines) * size * 1.28 + 2
    x0 = {"middle": x - w / 2, "start": x - 4, "end": x - w + 4}[anchor]
    y0 = y - size * 1.02 - (len(lines) - 1) * size * 1.28 + (len(lines) - 1) * size * 1.28
    rect = f'<rect class="lbg" x="{x0:.1f}" y="{y - size - 1:.1f}" width="{w:.1f}" height="{h:.1f}" rx="3"/>' if bg else ""
    del y0
    return rect + text(x, y, s, "al", anchor, size=size)


def lane(x: float, y1: float, y2: float, title: str, sub: str = "", w: float = 130, cls: str = "",
         **step) -> str:
    """泳道：顶部标题框 + 竖直生命线。"""
    inner = f'<line x1="{x}" y1="{y1 + 46}" x2="{x}" y2="{y2}" class="life"/>'
    inner += f'<rect x="{x - w / 2}" y="{y1}" width="{w}" height="46" rx="8" class="shape"/>'
    inner += text(x, y1 + (20 if sub else 28), title, "t", size=15, weight="600")
    if sub:
        inner += text(x, y1 + 37, sub, "sub", size=11.5)
    return g(inner, f"lane box {cls}", **step)


def bar(x: float, y1: float, y2: float, cls: str = "run", w: float = 14, label: str = "", **step) -> str:
    """竖直状态条（Run 运行 / 挂起 / 阻塞），``label`` 写在条右侧。"""
    inner = f'<rect x="{x - w / 2}" y="{y1}" width="{w}" height="{y2 - y1}" rx="3" class="shape"/>'
    if label:
        inner += text(x + w / 2 + 5, (y1 + y2) / 2 + 4, label, "bl", "start", size=12.5)
    return g(inner, f"bar {cls}", **step)


def hbar(x1: float, x2: float, y: float, cls: str = "run", h: float = 22, label: str = "", **step) -> str:
    """水平状态条（时间线用）。"""
    inner = f'<rect x="{x1}" y="{y - h / 2}" width="{x2 - x1}" height="{h}" rx="4" class="shape"/>'
    if label:
        inner += text((x1 + x2) / 2, y + 4.5, label, "bt", size=12.5)
    return g(inner, f"bar {cls}", **step)


def dot(x: float, y: float, r: float = 6, cls: str = "", label: str = "", anchor: str = "middle",
        dy: float = -12, size: float = 13, **step) -> str:
    inner = f'<circle cx="{x}" cy="{y}" r="{r}" class="shape"/>'
    if label:
        inner += text(x, y + dy, label, "al", anchor, size=size)
    return g(inner, f"dot {cls}", **step)


def badge(x: float, y: float, s: str, cls: str = "warn", size: float = 13, anchor: str = "start", **step) -> str:
    """带底色的小标签（⚠ 疑点、结局名）。"""
    w = sum(size if ord(c) > 0x2E80 else size * 0.58 for c in s) + 14
    x0 = {"start": x, "middle": x - w / 2, "end": x - w}[anchor]
    inner = f'<rect x="{x0:.1f}" y="{y - size - 3:.1f}" width="{w:.1f}" height="{size + 10:.1f}" rx="{(size + 10) / 2:.1f}" class="shape"/>'
    inner += text(x0 + w / 2, y + 1.5, s, "t", size=size)
    return g(inner, f"badge {cls}", **step)


def svg(width: int, height: int, body: str) -> str:
    return (f'<svg class="dia" viewBox="0 0 {width} {height}" preserveAspectRatio="xMidYMin meet" '
            f'xmlns="http://www.w3.org/2000/svg" role="img">{body}</svg>')
