"""外部给的模式串的唯一编译入口：线性时间的 RE2。

外部模式串指不是本仓代码写死的正则：模型的工具参数（``terminal_read`` / 终端等待的 ``pattern``、
``search_content``），以及仓库自带的忽略规则（``.gitignore`` / ``.fileignore`` 经 pathspec 翻译成的正则）。
它们一律不交给 Python ``re``：``re`` 会回溯，``(a+)+$`` 对一行 27 个字符就要几秒，且一次匹配期间不让出
GIL，冻住的是整个后端进程，而不只是调用方——调用方自己的时限检查也插不进去。RE2 的匹配耗时与输入长度
成正比，代价是不支持环视与反向引用，这类模式在编译时就报错。

``tests/test_untrusted_regex_guard.py`` 守着：``re`` 只能编译字面量或 ``re.escape`` 过的串。
"""

from __future__ import annotations

import functools
from typing import Any

import re2


class LinearRegex:
    """编译好的线性时间正则；只回答「这段文本里有没有命中」，调用方都只要这一点。"""

    _OPTIONS = re2.Options()
    # 无效模式由调用方按 ValueError 处理；RE2 默认还会往 stderr 写一行，落进后端控制台日志成噪音。
    _OPTIONS.log_errors = False

    def __init__(self, pattern: str, compiled: Any) -> None:
        self.pattern = pattern
        self._compiled = compiled

    @classmethod
    def compile(cls, pattern: str) -> LinearRegex:
        """编译（同一模式串只编译一次）。

        异常:
            ValueError: RE2 不接受的模式，消息是 RE2 给出的原因（如 ``invalid perl operator: (?<=``）。
        """
        return cls._compile(pattern)

    @classmethod
    @functools.lru_cache(maxsize=256)
    def _compile(cls, pattern: str) -> LinearRegex:
        try:
            return cls(pattern, re2.compile(pattern, options=cls._OPTIONS))
        except re2.error as exc:
            reason = exc.args[0] if exc.args else ""
            if isinstance(reason, bytes):
                reason = reason.decode("utf-8", errors="replace")
            raise ValueError(f"invalid regex (RE2 syntax): {reason}") from None

    def search(self, text: str) -> bool:
        try:
            return self._compiled.search(text) is not None
        except UnicodeEncodeError:
            # RE2 只收合法 UTF-8；Linux 上非 UTF-8 的文件名经 surrogateescape 解码后带代理字符（Python re
            # 照样能匹配）。每个坏字节换成一个 U+FFFD，仍占一个字符，通配与字符类照常匹配。
            valid = text.encode("utf-8", "surrogateescape").decode("utf-8", "replace")
            return self._compiled.search(valid) is not None
