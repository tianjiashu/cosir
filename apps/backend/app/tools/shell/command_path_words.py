"""从一行命令原文里取出可能是文件路径的 shell 词：终端输出认已读时的候选（``ReadsInOutput``）。

只挑候选，不作证据：挑多了、挑错了只是多读几个文件对不上，漏掉的只是认不出，判定全靠内容比对。所以这里
不模拟 shell：不展开变量、通配符、命令替换（展开后的路径只有 shell 知道，猜错的代价是读错文件），带这些
写法的词直接跳过；选项（``-n``）与赋值（``A=b``）跳过，``--file=path`` 与 ``rev:path``（``git show``）取
``=`` / ``:`` 之后的部分。Windows 的路径用反斜杠，按 POSIX 规则拆词会把它当转义吃掉，所以那里不做转义处理。
"""

from __future__ import annotations

import shlex
from typing import ClassVar

from app.common.host_platform import HostPlatform


class CommandPathWords:
    """无状态规则；不读文件系统。"""

    # 出现即说明这个词要经 shell 展开，原文不是最终路径。
    _expanding: ClassVar[frozenset[str]] = frozenset("$`*?[{")

    @classmethod
    def of(cls, command: str) -> tuple[str, ...]:
        """按出现顺序返回去重后的候选词；拆不开（引号不配对等）时退回按空白拆。"""

        words: list[str] = []
        for word in cls._split(command):
            candidate = cls._path_part(word)
            if candidate is not None and candidate not in words:
                words.append(candidate)
        return tuple(words)

    @classmethod
    def _split(cls, command: str) -> list[str]:
        windows = HostPlatform.current().windows
        lexer = shlex.shlex(command, posix=not windows, punctuation_chars=True)
        lexer.whitespace_split = True
        try:
            words = list(lexer)
        except ValueError:
            return command.split()
        return [cls._unquote(word) for word in words] if windows else words

    @staticmethod
    def _unquote(word: str) -> str:
        if len(word) >= 2 and word[0] == word[-1] and word[0] in "\"'":
            return word[1:-1]
        return word

    @classmethod
    def _path_part(cls, word: str) -> str | None:
        if not word or (word.startswith("-") and "=" not in word):
            return None
        if any(char in cls._expanding for char in word):
            return None
        if "=" in word:
            word = word.split("=", 1)[1]
        elif ":" in word and not cls._is_drive_path(word):
            word = word.split(":", 1)[1]
        if not word or all(char in "|&;<>()" for char in word):
            return None
        return word

    @staticmethod
    def _is_drive_path(word: str) -> bool:
        """``C:\\x`` / ``C:/x``：Windows 盘符路径里的冒号不是 ``rev:path`` 的分隔。"""
        return len(word) >= 3 and word[0].isalpha() and word[1] == ":" and word[2] in "\\/"
