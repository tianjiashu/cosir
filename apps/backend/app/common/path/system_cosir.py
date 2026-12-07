"""系统级 ``.cosir`` 路径与进程固定路径常量（唯一事实源）。

桌面宿主把系统级数据根通过 ``CODING_AGENT_DATA_DIR`` 注入；macOS/Windows 使用用户主目录，
后端再把所有运行期数据统一放入该根目录下的 ``.cosir`` 子目录。直接运行后端时，macOS/Windows
同样使用用户主目录，其他平台必须由桌面宿主注入 ``CODING_AGENT_DATA_DIR``，否则启动期路径解析失败。

路径布局：

``<DATA_DIR>/.cosir/.env``
``<DATA_DIR>/.cosir/logs/``
``<DATA_DIR>/.cosir/storage/app.sqlite3``
``<DATA_DIR>/.cosir/runtime/``
``<DATA_DIR>/.cosir/config/mcp_servers.json``
``<DATA_DIR>/.cosir/config/mcp_machine_state.json``（两个作用域 MCP 服务的本机测试记录与 OAuth 凭据）
``<DATA_DIR>/.cosir/config/skills.json``
``<DATA_DIR>/.cosir/config/terminal_sandbox_grants.json``
``<DATA_DIR>/.cosir/config/file_browser_visibility.json``（文件浏览器隐藏的本机绝对路径）
``<DATA_DIR>/.cosir/skills/``（cosir 专属 Skill；共享的 ``.agents/skills`` 见 ``app.common.path.shared_skills``）
``<DATA_DIR>/.cosir/scratch/<session_id>/``（会话临时目录，见 ``app.service.session.session_scratch``）
``<DATA_DIR>/.cosir/attachments/``（图片附件与 ``originals/`` 原件，见 ``app.service.attachment``）

本模块只做路径推导，不创建目录、不读写文件。目录创建由桌面宿主、日志配置和存储初始化
各自负责；``Settings.load`` 在加载系统 ``.env`` 后调用 ``reset``，使环境变量与固定路径重新对齐。

``.cosir`` 基名由 ``app.common.path.workspace_cosir.COSIR_DIR_NAME`` 固定，不作为配置项。
"""

from __future__ import annotations

import os
from collections.abc import Callable
from pathlib import Path
from typing import Any, Final

from app.common.host_platform import HostPlatform
from app.common.path.workspace_cosir import (
    COSIR_AGENT_CONFIG_DIR_NAME,
    COSIR_CONFIG_DIR_NAME,
    COSIR_DIR_NAME,
    COSIR_ENV_FILE_NAME,
    COSIR_INSTRUCTION_FILE_NAME,
    COSIR_MAIN_AGENT_PROMPT_FILE_NAME,
    COSIR_MCP_SERVERS_FILE_NAME,
    COSIR_SKILLS_CONFIG_FILE_NAME,
    COSIR_SKILLS_DIR_NAME,
)

_STORAGE_DIR_NAME: Final[str] = "storage"
_LOG_DIR_NAME: Final[str] = "logs"
_RUNTIME_DIR_NAME: Final[str] = "runtime"
_MCP_MACHINE_STATE_FILE_NAME: Final[str] = "mcp_machine_state.json"
_MODEL_CONFIG_FILE_NAME: Final[str] = "models.json"
_TERMINAL_SANDBOX_GRANTS_FILE_NAME: Final[str] = "terminal_sandbox_grants.json"
_FILE_BROWSER_VISIBILITY_FILE_NAME: Final[str] = "file_browser_visibility.json"
_DATABASE_FILE_NAME: Final[str] = "app.sqlite3"
_SCRATCH_DIR_NAME: Final[str] = "scratch"
_ATTACHMENTS_DIR_NAME: Final[str] = "attachments"
LOG_FILE_NAME: Final[str] = "backend.log"


def _env_path(name: str) -> Path | None:
    """读取并规范化路径环境变量。

    空串和纯空白按未设置处理；其余值仅去除首尾空白，不负责校验存在性或创建目录。
    """

    raw = os.environ.get(name)
    if raw is None:
        return None
    value = raw.strip()
    return Path(value) if value else None


def _resolve_data_dir() -> Path:
    """解析系统应用数据根。

    桌面模式使用宿主（Electron main 进程）注入的 ``CODING_AGENT_DATA_DIR``；直接运行后端时，平台允许
    （``HostPlatform.data_root_in_home``：macOS 与 Windows）就用当前用户主目录，否则抛出异常、要求注入
    ``CODING_AGENT_DATA_DIR``。``.cosir`` 子目录由本模块统一追加，不允许
    日志或数据库 各自选择根目录。
    """

    configured = _env_path("CODING_AGENT_DATA_DIR")
    if configured is not None:
        return configured
    if HostPlatform.current().data_root_in_home:
        return Path.home()
    raise RuntimeError(
        "未设置 CODING_AGENT_DATA_DIR 且当前平台不是 macOS/Windows；"
        "请由桌面宿主注入 CODING_AGENT_DATA_DIR，或在受支持的平台运行后端。"
    )


def _data_dir(data_dir: Path) -> Path:
    """返回系统应用数据根。"""

    return data_dir


def _system_cosir_dir(data_dir: Path) -> Path:
    """返回系统级 ``.cosir`` 目录。"""

    return data_dir / COSIR_DIR_NAME


def _log_dir(data_dir: Path) -> Path:
    """返回系统级 JSONL 日志目录。"""

    return _system_cosir_dir(data_dir) / _LOG_DIR_NAME


def _database_file(data_dir: Path) -> Path:
    """返回系统级主业务 SQLite 文件。"""

    return _system_cosir_dir(data_dir) / _STORAGE_DIR_NAME / _DATABASE_FILE_NAME


def _runtime_dir(data_dir: Path) -> Path:
    """返回系统级运行时目录。"""

    return _system_cosir_dir(data_dir) / _RUNTIME_DIR_NAME


_DERIVERS: Final[dict[str, Callable[[Path], Path]]] = {
    "DATA_DIR": _data_dir,
    "SYSTEM_COSIR_DIR": _system_cosir_dir,
    "LOG_DIR": _log_dir,
    "DATABASE_FILE": _database_file,
    "RUNTIME_DIR": _runtime_dir,
}


def _derive(data_dir: Path) -> dict[str, Path]:
    """按同一个数据根推导全部固定路径。"""

    return {name: derive(data_dir) for name, derive in _DERIVERS.items()}


_initial = _derive(_resolve_data_dir())
DATA_DIR: Path = _initial["DATA_DIR"]
SYSTEM_COSIR_DIR: Path = _initial["SYSTEM_COSIR_DIR"]
LOG_DIR: Path = _initial["LOG_DIR"]
DATABASE_FILE: Path = _initial["DATABASE_FILE"]
RUNTIME_DIR: Path = _initial["RUNTIME_DIR"]


def system_cosir_dir() -> Path:
    """返回系统级 ``.cosir`` 目录路径（``<数据根>/.cosir``）。"""

    return SYSTEM_COSIR_DIR


def system_instruction_file() -> Path:
    """返回系统级全局指令文件路径（``<system_cosir_dir>/AGENTS.md``）。"""

    return system_cosir_dir() / COSIR_INSTRUCTION_FILE_NAME


def system_main_agent_prompt_file() -> Path:
    """返回系统级主 Agent 系统提示词配置文件路径。"""

    return system_cosir_dir() / COSIR_MAIN_AGENT_PROMPT_FILE_NAME


def system_agent_config_dir() -> Path:
    """返回系统级子 Agent JSON 配置目录路径（``<system_cosir_dir>/agents``）。"""

    return system_cosir_dir() / COSIR_AGENT_CONFIG_DIR_NAME


def system_env_file() -> Path:
    """返回系统级基础环境配置文件路径（``<system_cosir_dir>/.env``）。"""

    return system_cosir_dir() / COSIR_ENV_FILE_NAME


def system_mcp_servers_file() -> Path:
    """返回系统级 MCP 服务配置文件路径。"""

    return system_cosir_dir() / COSIR_CONFIG_DIR_NAME / COSIR_MCP_SERVERS_FILE_NAME


def system_mcp_machine_state_file() -> Path:
    """返回 MCP 服务的本机记录文件路径（连接测试记录与 OAuth 凭据，见 ``mcp/machine_state``）。

    不和服务配置放在一起：workspace 配置可能随仓库共享，这些必须是本机事实。
    """

    return system_cosir_dir() / COSIR_CONFIG_DIR_NAME / _MCP_MACHINE_STATE_FILE_NAME


def system_model_config_file() -> Path:
    """返回模型配置文件路径：连接与其下模型的唯一事实源。

    只有系统级：文件里有 API Key，不能像 MCP、Skill 那样放进随仓库共享的 workspace ``.cosir``。
    """

    return system_cosir_dir() / COSIR_CONFIG_DIR_NAME / _MODEL_CONFIG_FILE_NAME


def system_terminal_sandbox_grants_file() -> Path:
    """返回终端沙箱放行的配置文件路径（见 ``service/configuration/terminal_sandbox_grants``）。

    只有系统级：放行让 Agent 的命令越过沙箱和本机其他程序通信，workspace 配置随仓库共享，
    放在那里等于让仓库作者给自己提权。沙箱里的命令对系统 ``.cosir`` 禁读禁写，改不了它。
    """

    return system_cosir_dir() / COSIR_CONFIG_DIR_NAME / _TERMINAL_SANDBOX_GRANTS_FILE_NAME


def system_file_browser_visibility_file() -> Path:
    """返回文件浏览器隐藏设置文件路径（见 ``service/file_browser/file_browser_visibility``）。

    只有系统级：隐藏的是这台电脑上的位置（本机绝对路径），工作区与本机标签共用，不随仓库共享。
    """

    return system_cosir_dir() / COSIR_CONFIG_DIR_NAME / _FILE_BROWSER_VISIBILITY_FILE_NAME


def system_cosir_skills_dir() -> Path:
    """返回系统级 cosir 专属 Skill 目录：只有 cosir 读，Agent 文件工具对它只读（见 ``ProtectedPaths``）。"""

    return system_cosir_dir() / COSIR_SKILLS_DIR_NAME


def system_scratch_dir() -> Path:
    """返回全部会话临时目录的根（``<system_cosir_dir>/scratch``）。

    Agent 文件工具对整个根只读、只对本会话的子目录可写（见 ``ProtectedPaths``）；目录的创建与回收归
    ``app.service.session.session_scratch``。
    """

    return system_cosir_dir() / _SCRATCH_DIR_NAME


def system_attachments_dir() -> Path:
    """返回图片附件库（``<system_cosir_dir>/attachments``）：全部会话共用，按内容寻址、永久保留。

    Agent 文件工具与沙箱终端对它只读（见 ``ProtectedPaths``）；目录的创建与文件布局归 ``AttachmentService``。
    """

    return system_cosir_dir() / _ATTACHMENTS_DIR_NAME


def session_scratch_dir(session_id: int) -> Path:
    """返回某个会话的临时目录：只由会话 id 推导，不入库。

    Session 主键开了 ``sqlite_autoincrement``，id 不复用，新会话不会撞上旧会话没回收掉的目录。目录名
    只用 id，路径尽量短（Windows 旧式 API 的 260 字符上限）。
    """

    return system_scratch_dir() / str(session_id)


def system_skills_config_file() -> Path:
    """返回系统级 Skill 启用状态配置文件路径。"""

    return system_cosir_dir() / COSIR_CONFIG_DIR_NAME / COSIR_SKILLS_CONFIG_FILE_NAME


def env_file() -> Path:
    """返回系统级运行配置文件路径（``<数据根>/.cosir/.env``）。"""

    return system_env_file()


def reset() -> None:
    """按当前进程环境重新计算全部固定路径常量。"""

    globals().update(_derive(_resolve_data_dir()))


def override(**kwargs: Any) -> None:
    """为测试覆盖固定路径。

    传入 ``DATA_DIR`` 时会先按新的数据根重算所有派生路径，再应用其它显式覆盖值；不传入
    ``DATA_DIR`` 时只覆盖指定路径。生产代码不得调用，测试应在收尾调用 ``reset``。
    """

    invalid = set(kwargs) - set(_DERIVERS)
    if invalid:
        raise ValueError(f"unknown paths to override: {sorted(invalid)}")
    for name, value in kwargs.items():
        if not isinstance(value, Path):
            raise TypeError(f"{name} must be a pathlib.Path, got {type(value).__name__}")

    if "DATA_DIR" in kwargs:
        globals().update(_derive(kwargs["DATA_DIR"]))
    globals().update(kwargs)


__all__ = [
    *list(_DERIVERS),
    "override",
    "reset",
    "env_file",
    "LOG_FILE_NAME",
    "system_cosir_dir",
    "system_instruction_file",
    "system_main_agent_prompt_file",
    "system_mcp_servers_file",
    "system_model_config_file",
    "system_mcp_machine_state_file",
    "system_cosir_skills_dir",
    "system_scratch_dir",
    "system_attachments_dir",
    "session_scratch_dir",
    "system_skills_config_file",
    "system_agent_config_dir",
    "system_env_file",
    "COSIR_DIR_NAME",
    "COSIR_AGENT_CONFIG_DIR_NAME",
    "COSIR_INSTRUCTION_FILE_NAME",
    "COSIR_MAIN_AGENT_PROMPT_FILE_NAME",
    "COSIR_ENV_FILE_NAME",
]
