"""文件浏览器的隐藏设置：一份系统级的本机绝对路径列表，工作区与本机两种来源共用。

为什么系统级、按绝对路径：隐藏是用户对「这台电脑上这个位置」的偏好，同一个文件夹在工作区里看和从本机标签看
是同一个位置，隐藏应当两处一起生效；放在工作区 ``.cosir`` 里会随仓库共享，也覆盖不到工作区外。代价是工作区
整体搬了目录，原来的隐藏项按旧路径失效（绿地取舍，不追踪搬家）。

规则按展示路径匹配，不解析链接目标：隐藏链接不会隐藏其实际目标。路径存规范写法（``normpath``、分隔符 ``/``、
Windows 盘符大写、UNC 根 ``//server/share``，与前端 ``LocalPath.text`` 一致）；比较在 macOS 与 Windows 上
不分大小写（同 ``LocalPath`` 的比较口径），Linux 精确。独立于 Agent 的 ``.fileignore`` 与访问权限。

配置缺失视为空且不落盘；恢复已删除路径也不要求磁盘条目仍存在。
"""

from __future__ import annotations

from dataclasses import dataclass
from functools import cached_property
from pathlib import Path, PurePosixPath

from pydantic import BaseModel, ConfigDict, Field, ValidationError, field_validator

from app.common.config.logging.logger import log
from app.common.host_platform import HostPlatform
from app.common.path.relative_path import has_nul
from app.common.path.system_cosir import system_cosir_dir, system_file_browser_visibility_file
from app.common.value_fingerprint import value_fingerprint
from app.service.configuration import file_store


class _Document(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True)
    ignored_paths: list[str] = Field(default_factory=list)

    @field_validator("ignored_paths")
    @classmethod
    def normalize(cls, values: list[str]) -> list[str]:
        return sorted({FileBrowserVisibility.canonical(value) for value in values})


@dataclass(frozen=True)
class VisibilityChange:
    settings: FileBrowserVisibility
    # 本次实际变化的路径（规范写法）；撤销只需反向修改它们。
    changed_paths: tuple[str, ...]


@dataclass(frozen=True)
class FileBrowserVisibility:
    """一次读取得到的隐藏设置；读改写经 :meth:`change` 在文件锁内完成。"""

    ignored_paths: tuple[str, ...]
    revision: str

    @staticmethod
    def canonical(raw: str) -> str:
        """本机绝对路径的规范写法（见模块说明；写法规则是平台事实，``HostPlatform.absolute_path``）。

        异常:
            ValueError: 不是绝对路径、含 NUL，或是文件系统根本身。
        """
        if has_nul(raw):
            raise ValueError("隐藏项必须是本机绝对路径")
        try:
            absolute = HostPlatform.current().absolute_path(raw)
        except ValueError as exc:
            raise ValueError("隐藏项必须是本机绝对路径") from exc
        if absolute.is_root:
            raise ValueError("不能隐藏文件系统根")
        return absolute.text

    @cached_property
    def _keys(self) -> frozenset[str]:
        return frozenset(self._fold(path) for path in self.ignored_paths)

    def hides(self, path: Path) -> bool:
        """``path``（绝对路径，界面看到的写法）或它的任一上级被隐藏。

        逐段判断，避免 ``src/a`` 误伤 ``src/abc``；文件改成目录后仍沿用同一路径设置。
        """
        if not self._keys:
            return False
        key = PurePosixPath(self._fold(self.canonical(str(path))))
        return any(str(part) in self._keys for part in (key, *key.parents))

    @classmethod
    def read(cls) -> FileBrowserVisibility:
        """当前设置；文件缺失视为空。

        异常:
            ValueError: 文件内容不合法（提示用户检查该文件）。
            ConfigurationFileError: 文件无法读取（``OSError`` 子类）。
        """
        path = system_file_browser_visibility_file()
        if not path.exists():
            return cls._of(_Document())
        content = file_store.read_text(path, root=system_cosir_dir())
        try:
            document = _Document.model_validate_json(content)
        except ValidationError as exc:
            log.warning(
                "file_browser_visibility_invalid",
                extra={"msg": "文件浏览器隐藏配置无效", "data": {"path": str(path)}},
            )
            raise ValueError(f"文件浏览器隐藏配置无效，请检查 {path}") from exc
        return cls._of(document)

    @classmethod
    def change(cls, paths: list[str], *, ignored: bool) -> VisibilityChange:
        """隐藏或恢复一批路径；锁覆盖读改写，只有实际变化时才落盘。

        异常:
            ValueError: 某个路径不合法（整批拒绝，不部分生效），或现有文件内容不合法。
        """
        requested = set(_Document(ignored_paths=paths).ignored_paths)
        path = system_file_browser_visibility_file()
        with file_store.locked(path):
            current = set(cls.read().ignored_paths)
            changed = requested - current if ignored else requested & current
            updated = current | requested if ignored else current - requested
            document = _Document.model_construct(ignored_paths=sorted(updated))
            if changed:
                file_store.write_json(path, document, root=system_cosir_dir())
                log.info(
                    "file_browser_visibility_changed",
                    extra={
                        "msg": "文件浏览器隐藏设置已更新",
                        "data": {"ignored": ignored, "paths": sorted(changed)},
                    },
                )
            return VisibilityChange(cls._of(document), tuple(sorted(changed)))

    @staticmethod
    def _fold(path: str) -> str:
        return HostPlatform.current().fold_case(path)

    @classmethod
    def _of(cls, document: _Document) -> FileBrowserVisibility:
        paths = tuple(document.ignored_paths)
        # 列表按原序比较：同一组路径换了顺序也算设置变了，续页的旧快照作废，宁可多重取一次。
        revision = value_fingerprint(list(paths))
        return cls(paths, revision)
