"""文本内容指纹：判断两段文本「内容是否等价」，排版空白的差异不算变化。

提示词来源的配置对账（``core/context/prompt_sources``）与 Skill 目录的同一份判定（``SkillCatalog``）问的是
同一个问题，共用这一条规则，不在各处各写一份哈希。

等价规则：统一换行（CRLF / CR → LF）、去掉每行行尾空白、连续空行合并为一行、去掉首尾空行，再取哈希。
- 只忽略空白排版：编辑器去行尾空格、调空行、换换行风格不该让 Agent 收到「规则变了」并重读整份全文，
  也不该让只差空白的两份 Skill 算成冲突。
- 行首缩进与标点不忽略：Markdown 列表层级、代码块与 YAML 靠缩进表达结构，标点可能改变含义（「不要删除。」
  与「不要，删除」）；漏报的代价（Agent 照旧规则做事）远大于多报一次。
- 首行缩进同理保留，所以只去首尾空行，不对整份 ``strip()``。

只用于文本内容等价判定；结构化值（配置对象、工具定义）用 ``common/value_fingerprint.py``。
版本或冲突检测必须逐字节（只改空格也是一次真实写入），不得用它：配置文件的
``base_revision``（``service/configuration/file_store.py``）、配置提议的 ``before_fingerprint``；文件元数据签名
（要不要重读）见 ``common/file_signature.py``。
"""

from __future__ import annotations

import hashlib


def text_fingerprint(*parts: str) -> str:
    """各段文本按等价规则规范化后的 SHA-256 前 16 位（64 位，只做相等比较，不做安全用途）。

    段与段之间以 ``\\0`` 分隔，``("a", "b")`` 与 ``("ab",)`` 不等价。结果会写进上下文 metadata 作为对账基准，
    规则一改，已有基准全部失配，各 Session 下次对账会把现有配置重发一次。
    """

    digest = hashlib.sha256()
    for part in parts:
        digest.update(_normalized(part).encode("utf-8"))
        digest.update(b"\0")
    return digest.hexdigest()[:16]


def _normalized(text: str) -> str:
    lines: list[str] = []
    for line in text.replace("\r\n", "\n").replace("\r", "\n").split("\n"):
        line = line.rstrip()
        if line or (lines and lines[-1]):
            lines.append(line)
    while lines and not lines[-1]:
        lines.pop()
    return "\n".join(lines)
