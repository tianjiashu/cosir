"""配置提议改的「目标」：一个可整份读写状态的配置对象（一个 MCP 服务、一个子 Agent、一份文档……）。

统一的做法是「目标状态」：每个目标都能读出当前状态（可 JSON 化的值，不存在为 ``None``）、写入任意状态（``None``
即删除）。于是提议、应用与过期判定是同一套规则：

- 提议时记下目标状态的指纹（``ProposalItem.before_fingerprint``）；
- 应用时在目标的文件锁内重读、比对指纹，一致才写入「目标状态」——提议之后在别处改过的不会被冲掉。

写入一律经各领域 service 的既有入口（校验、文件锁、原子写都在那里），这里不直接碰配置文件。每类目标一个文件
（同目录），按条目记下的身份重建目标见 ``descriptor``。导入 Skill 没有可整份读写的目标状态（是一整个目录），不是目标，
见 ``kinds/skill.py`` 的 ``SkillImportKind``。
"""

from __future__ import annotations

import hashlib
import json
from abc import ABC, abstractmethod
from contextlib import AbstractContextManager
from pathlib import Path

from pydantic import JsonValue

from app.models.configuration_proposal import ItemVerification
from app.service.configuration import file_store

State = JsonValue


class ConfigurationTarget(ABC):
    """一个可整份读写状态的配置目标；写入经领域 service，锁取目标所在文件的锁（``file_store.locked`` 可重入，
    领域 service 内部再取同一把锁不会死锁），于是「比对指纹 + 写入」对同一文件的其他写入方是原子的。"""

    @property
    @abstractmethod
    def lock_path(self) -> Path: ...

    @property
    @abstractmethod
    def descriptor(self) -> dict[str, JsonValue]:
        """重建同一目标所需的全部事实（存进条目的 ``identity``，应用前判过期用）。

        见 ``descriptor.target_from_descriptor``。
        """

    @abstractmethod
    def read_state(self) -> State | None: ...

    @abstractmethod
    def write_state(self, state: State | None) -> None: ...

    def comparable(self, state: State | None) -> State | None:
        """参与指纹的部分；含密钥的目标去掉密钥原文（指纹会随提议进数据库）。"""
        return state

    def fingerprint(self, state: State | None) -> str:
        """``state`` 可比对部分的指纹；``None``（目标不存在）也有固定指纹，于是「本来没有」同样能判过期。"""

        canonical = json.dumps(
            self.comparable(state), ensure_ascii=False, sort_keys=True, separators=(",", ":")
        )
        return hashlib.sha256(canonical.encode("utf-8")).hexdigest()

    def locked(self) -> AbstractContextManager[None]:
        """目标文件的锁（可重入）：比对指纹与写入在同一把锁里。"""
        return file_store.locked(self.lock_path)

    async def verify(self, state: State | None) -> tuple[ItemVerification | None, str | None]:
        """写入后的验证；没有验证手段的目标返回 ``(None, None)``。"""
        return None, None

    @staticmethod
    def _root_text(root: str | Path | None) -> str | None:
        return None if root is None else str(root)
