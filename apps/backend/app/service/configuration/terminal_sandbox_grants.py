"""终端沙箱放行配置（系统级 ``config/terminal_sandbox_grants.json``）的读、按字段改写与命令启动时的展开。

配置文件是唯一事实源：命令启动时现读，不缓存、不监听，改了下一条命令就按新的来；模型经终端权限通知
得知变化（``request_notices``）。只由用户在配置页改写，Agent 只能经 ``read_configuration`` 只读查看。
"""

from __future__ import annotations

import os
from collections.abc import Mapping
from pathlib import Path
from typing import Any

from app.common.config.logging.logger import log
from app.models.terminal_sandbox_grants import TerminalSandboxGrants
from app.service.configuration import file_store
from app.service.configuration.variable_references import (
    find_references,
    is_reserved,
    substitute,
)
from app.common.path.system_cosir import system_cosir_dir, system_terminal_sandbox_grants_file


class TerminalSandboxGrantsError(ValueError):
    """放行配置文件无法读取或不符合契约。"""


def read_grants() -> TerminalSandboxGrants:
    """读配置原样内容（未展开变量、不按平台裁剪），供配置页与只读视图展示。

    异常:
        TerminalSandboxGrantsError: 文件读不了或格式无效。
    """

    return file_store.read_json_model(
        system_terminal_sandbox_grants_file(),
        TerminalSandboxGrants,
        error=TerminalSandboxGrantsError,
        label="终端沙箱放行配置",
        log_data={},
    )


def update_grants(changes: Mapping[str, Any]) -> TerminalSandboxGrants:
    """只改写请求里给出的字段，在文件锁内基于最新文件合并，其余字段（可能刚被外部改过）原样保留。

    异常:
        ValueError: 字段值不合法（服务名、通配范围、socket 路径）；接入层映射为 400。
        TerminalSandboxGrantsError: 现有文件读不了或格式无效：不在坏文件上合并，先让用户修好。
    """

    path = system_terminal_sandbox_grants_file()
    with file_store.locked(path):
        merged = TerminalSandboxGrants.model_validate({**read_grants().model_dump(), **changes})
        file_store.write_json(path, merged, root=system_cosir_dir())
    log.info(
        "terminal_sandbox_grants_updated",
        extra={"msg": "终端沙箱放行已更新", "data": {"fields": sorted(changes), **merged.model_dump()}},
    )
    return merged


def grants_in_effect() -> TerminalSandboxGrants:
    """这台机器上生效的放行（按平台裁剪、未展开变量），命令策略与模型通知共用。

    失败即关闭：文件坏了按没有放行处理（``read_grants`` 已记日志）。放行只放宽边界，少放不会让命令
    越权，不该因此让所有命令都启动失败。
    """

    try:
        return read_grants().in_effect()
    except TerminalSandboxGrantsError:
        return TerminalSandboxGrants()


def grants_for_command(environ: Mapping[str, str] | None = None) -> TerminalSandboxGrants:
    """一条命令启动时落进策略的放行：在 :func:`grants_in_effect` 之上展开 ``${VAR}``、socket 解析成真实路径。

    变量没设置或引用宿主契约变量的那一条跳过并记日志，其余照常生效。
    """

    grants = grants_in_effect()
    if not grants.unix_sockets:
        return grants
    env = os.environ if environ is None else environ
    sockets: list[str] = []
    for entry in grants.unix_sockets:
        if (path := _expanded_socket(entry, env)) is not None:
            sockets.append(path)
    return grants.model_copy(update={"unix_sockets": tuple(dict.fromkeys(sockets))})


def _expanded_socket(entry: str, environ: Mapping[str, str]) -> str | None:
    reserved = [ref.name for ref in find_references(entry) if is_reserved(ref.name)]
    missing: list[str] = []
    value = "" if reserved else substitute(entry, environ, missing)
    if reserved or missing or not value.startswith("/"):
        log.warning(
            "terminal_sandbox_socket_grant_skipped",
            extra={
                "msg": "socket 放行展开后不是可用的绝对路径，本条命令跳过它",
                "data": {"entry": entry, "missing": missing, "reserved": reserved},
            },
        )
        return None
    # Seatbelt 按真实路径匹配：/tmp、/var 在 macOS 上是 /private 下的链接。socket 没起时文件不存在，
    # resolve 照样给出规范路径，服务起来后就能连上。
    return str(Path(value).resolve())
