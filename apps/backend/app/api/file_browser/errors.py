"""文件浏览接口的「文件系统错误 → HTTP 错误」唯一映射。

三组路由与资源响应（``FileResourceResponse``）都经 :func:`file_errors` 收敛，service 不认识 HTTP；流启动之后的
错误不经这里，由 ``ndjson_streams`` 在流内以一条错误帧结束。
"""

from collections.abc import Iterator
from contextlib import contextmanager

from app.api.errors.error_body import api_error
from app.service.file_browser import FileConflictError


@contextmanager
def file_errors() -> Iterator[None]:
    """文件系统错误在 HTTP 边界唯一映射；流启动后的错误通过流内 error 收敛。

    两种「不存在」带不同的错误码：``FILE_NOT_FOUND`` 是目标的一种状态（已删除、移动或从未存在），前端
    据此不开标签、展示为中性的「文件不存在」；``WORKSPACE_NOT_FOUND`` 是整个工作区不可用。

    界面读取不限范围（链接指向哪里就读哪里），``PermissionError`` 只来自系统权限，中性 403；设备与伪文件是
    ``ValueError``，与「不是普通文件」同归 400。
    """
    try:
        yield
    except KeyError as exc:
        raise api_error(404, "WORKSPACE_NOT_FOUND", "工作区已不存在") from exc
    except FileNotFoundError as exc:
        raise api_error(404, "FILE_NOT_FOUND", "文件不存在") from exc
    except PermissionError as exc:
        raise api_error(403, "FILE_ACCESS_DENIED", "无法访问文件：系统拒绝读取") from exc
    except FileConflictError as exc:
        raise api_error(409, "FILE_CHANGED", str(exc), retryable=True) from exc
    except UnicodeError as exc:
        raise api_error(422, "FILE_DECODE_FAILED", "文本解码失败，请选择其他编码") from exc
    except (ValueError, RuntimeError) as exc:
        raise api_error(400, "FILE_NOT_READABLE", str(exc)) from exc
    except OSError as exc:
        raise api_error(422, "FILE_READ_FAILED", "文件无法读取，请刷新后重试") from exc
