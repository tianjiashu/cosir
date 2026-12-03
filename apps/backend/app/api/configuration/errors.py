"""系统配置中心各子域共用的 HTTP 错误映射。

各配置子域的领域异常类不同：本模块是「领域异常 → HTTP 状态码与错误码」的唯一映射点（错误体形状归
``app.api.error_response``），避免每个路由模块各写一份。各路由模块把调用 service 的那段包进
``with ConfigurationErrorMapping():``。

做成上下文管理器而不是「``except Exception`` 后交给映射函数」：只接住认得的异常类型，其余异常不经
捕获直接上浮给全局异常处理中间件，路由里也就没有吞一切异常的 ``except``（ruff ``BLE001`` 守着）。

本模块只做映射与抛出：不读写配置文件、不构造成功响应、不装配 service 依赖。
"""

from __future__ import annotations

from types import TracebackType

from fastapi import HTTPException

from app.api.error_response import api_error
from app.api.schemas.response.SkillImportConflictResponse import SkillImportConflictResponse
from app.service.configuration.file_store import ConfigurationRevisionConflict
from app.service.configuration.skills.skill_import import SkillImportConflict


class ConfigurationErrorMapping:
    """把块内抛出的配置领域异常映射为 ``HTTPException``；不认得的异常原样上浮。

    映射:
        404（``KeyError``，目标配置不存在）、409（``SkillImportConflict``，导入与现有同名 Skill 冲突，
        ``detail.conflict`` 带明细；``FileExistsError``，同名配置已存在；``ConfigurationRevisionConflict``，
        整份替换的基准版本已过期，``detail.current_revision`` 带当前版本）、400（各子域校验异常与路径
        越界，都是 ``ValueError`` 子类）、500（``PermissionError``，本机文件不可写；``OSError`` 含
        ``ConfigurationFileError``，配置文件读写失败）。
    """

    def __enter__(self) -> None:
        return None

    def __exit__(
        self,
        exc_type: type[BaseException] | None,
        exc: BaseException | None,
        traceback: TracebackType | None,
    ) -> None:
        if exc is not None and (error := self._http_error(exc)) is not None:
            raise error from exc

    @staticmethod
    def _http_error(exc: BaseException) -> HTTPException | None:
        if isinstance(exc, KeyError):
            return api_error(404, "configuration_not_found", "配置不存在")
        if isinstance(exc, SkillImportConflict):
            return api_error(
                409,
                "skill_import_conflict",
                str(exc),
                conflict=SkillImportConflictResponse.from_conflict(exc).model_dump(),
            )
        if isinstance(exc, ConfigurationRevisionConflict):
            return api_error(
                409,
                "configuration_revision_conflict",
                str(exc),
                current_revision=exc.current_revision,
            )
        if isinstance(exc, FileExistsError):
            return api_error(409, "configuration_conflict", str(exc))
        if isinstance(exc, ValueError):
            return api_error(400, "configuration_invalid", str(exc))
        if isinstance(exc, PermissionError):
            return api_error(500, "configuration_permission_denied", "配置文件不可写")
        if isinstance(exc, OSError):
            return api_error(500, "configuration_io_failed", "配置文件读写失败")
        return None
