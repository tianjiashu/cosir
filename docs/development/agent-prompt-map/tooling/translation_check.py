"""译文的机器核对：受保护记号（标签、模板变量、反引号、标识符、路径、URL）必须与原文逐字一致，行数一致。

只挡「能机器判断的偏差」；意思译得对不对仍靠人或独立审校。没过的段在页面上照英文显示。
"""

import re
from collections import Counter

_PATTERNS = [
    r"</?[A-Za-z_][\w:-]*(?:\s[^<>\n]*)?/?>",  # 标签
    r"\{[^{}\s]{1,60}\}",  # 模板变量
    r"`[^`\n]+`",  # 反引号
    r"https?://[^\s)\]'\"，。]+",  # URL
    r"\b[A-Za-z]+(?:_[A-Za-z0-9]+)+\b",  # snake_case
    r"\b[a-z]+[A-Z][A-Za-z0-9]*\b",  # camelCase
    r"(?:\.{0,2}/)?(?:[\w.-]+/)+[\w.-]+",  # 路径
]
# re.ASCII：中文紧贴标识符时 \b 仍按 ASCII 判边界，否则「request_notices中」会被当成一个词。
_TOKENS = re.compile("|".join(f"(?:{p})" for p in _PATTERNS), re.ASCII)


def _tokens(text: str) -> Counter:
    return Counter(m.group(0) for m in _TOKENS.finditer(text))


def problems(src: str, zh: str) -> list[str]:
    """返回译文的问题列表；空列表即通过。"""
    found = []
    a, b = _tokens(src), _tokens(zh)
    if a != b:
        if a - b:
            found.append("缺少: " + ", ".join(list(a - b)[:6]))
        if b - a:
            found.append("多出: " + ", ".join(list(b - a)[:6]))
    if src.count("\n") != zh.count("\n"):
        found.append(f"行数不同: 原文 {src.count(chr(10)) + 1} 行, 译文 {zh.count(chr(10)) + 1} 行")
    if not re.search(r"[一-鿿]", zh):
        found.append("译文没有中文")
    return found
