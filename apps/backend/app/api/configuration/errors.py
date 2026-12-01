"""系统配置中心各子域共用的 HTTP 错误映射。

各配置子域的领域异常类不同：本模块是「领域异常 → HTTP 状态码与错误码」的唯一映射点（错误体形状归
``app.api.error_response``），避免每个路由模块各写一份。各路由模块以 ``except Exception as exc:
raise_configuration_error(exc)`` 的形态调用。

本模块只做映射与抛出：不读写配置文件、不构造成功响应、不装配 service 依赖。
"""

from __future__ import annotations

from typing import NoReturn

from app.api.error_response import api_error
from app.api.schemas.response.SkillImportConflictResponse import SkillImportConflictResponse
from app.service.configuration.file_store import ConfigurationRevisionConflict
from app.service.configuration.skills.skill_import import SkillImportConflict


def raise_configuration_error(exc: Exception) -> NoReturn:
    """把配置中心抛出的异常映射为 ``HTTPException``。

    参数:
        exc: 路由函数捕获到的原始异常。

    返回:
        无返回；签名标注 ``NoReturn``，所有分支都以抛出结束。

    异常:
        HTTPException: 404（``KeyError``，目标配置不存在）、409（``SkillImportConflict``，导入与现有
            同名 Skill 冲突，``detail.conflict`` 带明细；``FileExistsError``，同名配置已存在；
            ``ConfigurationRevisionConflict``，整份替换的基准版本已过期，``detail.current_revision``
            带当前版本）、
            400（``ConfigurationPathError`` / ``AgentConfigurationError`` /
            ``InstructionConfigurationError`` / ``EnvironmentConfigurationError`` /
            ``AgentProfileConfigError`` / ``ValueError``，请求内容或路径不合法）、
            500（``PermissionError``，本机文件不可写；``ConfigurationFileError`` / ``OSError``，
            配置文件读写失败）。
        Exception: 未匹配的异常原样重抛，交给全局异常处理中间件。
    """

    if isinstance(exc, KeyError):
        raise api_error(404, "configuration_not_found", "配置不存在") from exc
    if isinstance(exc, SkillImportConflict):
        raise api_error(
            409,
            "skill_import_conflict",
            str(exc),
            conflict=SkillImportConflictResponse.from_conflict(exc).model_dump(),
        ) from exc
    if isinstance(exc, ConfigurationRevisionConflict):
        raise api_error(
            409, "configuration_revision_conflict", str(exc), current_revision=exc.current_revision
        ) from exc
    if isinstance(exc, FileExistsError):
        raise api_error(409, "configuration_conflict", str(exc)) from exc
    # 各配置子域的校验异常（含路径越界）都是 ValueError 子类，统一映射为 400。
    if isinstance(exc, ValueError):
        raise api_error(400, "configuration_invalid", str(exc)) from exc
    if isinstance(exc, PermissionError):
        raise api_error(500, "configuration_permission_denied", "配置文件不可写") from exc
    # 读写失败（``ConfigurationFileError`` 是 OSError 子类）。
    if isinstance(exc, OSError):
        raise api_error(500, "configuration_io_failed", "配置文件读写失败") from exc
    raise exc
