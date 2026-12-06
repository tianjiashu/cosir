"""构建一条命令的有效权限；Rust 和沙箱外的终端观察消费同一份路径事实。

收敛三件事：会话模式、这条命令批准过的提权档位、命令启动时读到的用户放行（只在沙箱里有意义，
不进沙箱的命令不带）。
"""

from __future__ import annotations

import json
import os
import sys
from pathlib import Path

from pydantic import BaseModel, ConfigDict

from app.common.host_platform import HostPlatform
from app.common.path.file_identity import FileIdentity, RootDirectory
from app.common.path.system_cosir import (
    system_cosir_dir,
    system_cosir_skills_dir,
    system_scratch_dir,
)
from app.models.terminal_permissions import TerminalEscalation, TerminalPermissionMode
from app.models.terminal_sandbox_grants import TerminalSandboxGrants


class TerminalExecutionPolicy(BaseModel):
    """启动时冻结；后台读取沿用它，不随读取者的 Run 模式改变。"""

    model_config = ConfigDict(frozen=True, extra="forbid")
    full_access: bool
    network: bool
    writable_roots: tuple[str, ...] = ()
    writable_exceptions: tuple[str, ...] = ()
    denied_read: tuple[str, ...] = ()
    readable_exceptions: tuple[str, ...] = ()
    readonly_roots: tuple[str, ...] = ()
    grants: TerminalSandboxGrants = TerminalSandboxGrants()

    @staticmethod
    def _contains(root: str, path: Path) -> bool:
        """沿用文件身份边界；macOS 大小写与 firmlink 别名不构成新权限。"""
        base = Path(root)
        try:
            if base.is_dir():
                return RootDirectory.at(base).contains(path)
            if base.exists() and path.exists():
                return FileIdentity.of(base) == FileIdentity.of(path)
        except OSError:
            pass
        # 不存在的目标仍需守住路径范围；权限计划的根在启动边界会再次验证存在性。
        platform = HostPlatform.current()
        left, right = (
            platform.fold_case(str(path.resolve())),
            platform.fold_case(str(base.resolve())),
        )
        # ``resolve()`` 给出系统规范写法，分隔符取规范的那一个（Windows ``\\``，POSIX ``/``）。
        separator = platform.separators[0]
        return left == right or left.startswith(right.rstrip(separator) + separator)

    def can_read(self, path: Path) -> bool:
        if self.full_access:
            return True
        resolved = path.resolve()
        return not any(self._contains(root, resolved) for root in self.denied_read) or any(
            self._contains(root, resolved) for root in self.readable_exceptions
        )

    @classmethod
    def for_command(
        cls,
        *,
        mode: TerminalPermissionMode,
        workspace: Path,
        writable_root: Path,
        scratch: Path,
        escalation: TerminalEscalation | None,
        grants: TerminalSandboxGrants,
    ) -> TerminalExecutionPolicy:
        """``in_sandbox`` 时网络开放、可写根加上 ``/``，控制目录与系统数据仍由只读与禁读集合从每个写域里扣除；
        ``no_sandbox`` 与完全访问模式一样不进沙箱，``grants`` 只对进沙箱的策略有意义，其余丢弃。

        放行由调用方读好交进来（工具层经 ``service/configuration/terminal_sandbox_grants`` 现读）：运行时
        不依赖应用层（``test_terminal_runtime_import_boundary``）。"""
        if mode == "full_access" or escalation == "no_sandbox":
            return cls(full_access=True, network=True)
        escalated = escalation == "in_sandbox"
        reserved = workspace / ".cosir"
        data = system_cosir_dir().resolve()
        # 实际执行的控制程序不能被沙箱命令改写后用于下一次无沙箱启动。
        controls = [
            Path(
                os.environ.get(
                    "CODING_AGENT_BACKEND_CODE_ROOT", str(Path(__file__).resolve().parents[3])
                )
            ).resolve(),
            reserved.resolve(),
            data,
        ]
        controls.extend(
            Path(root).resolve()
            for root in json.loads(os.environ.get("CODING_AGENT_CONTROL_CODE_ROOTS", "[]"))
        )
        # 运行后端的解释器与它的标准库、依赖：由运行时事实推出，不靠宿主转交（开发期是 uv 管理的 CPython）。
        controls.extend({Path(sys.prefix).resolve(), Path(sys.base_prefix).resolve()})
        roots = [writable_root.resolve()]
        if escalated:
            roots.append(Path("/"))
        return cls(
            full_access=False,
            network=escalated,
            writable_roots=tuple(dict.fromkeys(map(str, roots))),
            writable_exceptions=(str(scratch.resolve()),),
            denied_read=(str(data),),
            readable_exceptions=tuple(
                str(p.resolve())
                for p in (system_cosir_skills_dir(), system_scratch_dir())
                if p.is_dir()
            ),
            readonly_roots=tuple(dict.fromkeys(str(p.resolve()) for p in controls)),
            grants=grants,
        )
