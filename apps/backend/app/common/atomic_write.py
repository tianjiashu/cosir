"""文件的原子替换协议与文本格式检测（通用文件工具）。

本模块是「同目录唯一临时文件 → fsync → ``os.replace`` → 目录项持久化」的唯一实现：任何写盘点都经
:func:`atomic_write_bytes`，不再各自抄一份（曾有三份，且已漂移）。本模块不解析任何业务语义。

设计边界：
- ``atomic_write_bytes``：把字节安全落盘；失败清理临时文件，目标保持原内容。提供
  ``containment_root`` 时在建目录后与替换前各校验一次路径仍在根内。
- ``atomic_write_text``：在原子替换前按目标文件既有 BOM/CRLF 保留行尾与 BOM，避免 Windows
  文件被 LF 化。
- ``sync_directory_after_change``：替换或删除后把目录项持久化，失败只记日志。
- ``detect_line_ending``：检测文本行尾。
"""

import errno
import os
import tempfile
from pathlib import Path

from app.common.config.constant import Constant
from app.common.config.logging.logger import log
from app.common.host_platform import HostPlatform
from app.common.path.file_identity import RootDirectory

# 临时文件统一前缀：残留在任何目录里的临时文件都靠它识别与清理。
_TEMP_FILE_PREFIX = ".tmp_write_"


def atomic_write_bytes(
    path: Path,
    data: bytes,
    *,
    mode: int | None = None,
    containment_root: Path | None = None,
) -> None:
    """把 ``data`` 原子替换到 ``path``。

    参数:
        path: 目标文件路径。
        data: 待写入的完整字节内容。
        mode: 临时文件在写入后、替换前设置的权限（如配置文件的 ``0o600``）；为 None 时沿用
            ``tempfile.mkstemp`` 的默认权限。
        containment_root: 可选的写边界根目录；提供时在建目录后与替换前各校验一次。

    返回:
        无。

    异常:
        OSError: 目录创建、文件写入、替换失败时向上抛出；路径越出 containment 根时为 ``EPERM``。

    副作用:
        必要时创建父目录；在 ``path`` 同目录创建唯一临时文件并 ``fsync``，替换目标后同步目录项；
        失败时清理临时文件。
    """

    target = Path(path)
    directory = target.parent
    _assert_contained(directory, containment_root)
    directory.mkdir(parents=True, exist_ok=True)
    _assert_contained(target, containment_root)
    file_descriptor, temp_path = tempfile.mkstemp(dir=str(directory), prefix=_TEMP_FILE_PREFIX)
    try:
        if mode is not None:
            os.chmod(temp_path, mode)
        with os.fdopen(file_descriptor, "wb") as file:
            file.write(data)
            # 落盘前把用户态缓冲与页缓存刷到磁盘：否则 os.replace 只替换目录项，
            # 进程崩溃/断电时可能只留下空壳或半写文件，原子写语义不成立。
            file.flush()
            os.fsync(file.fileno())
        _assert_contained(target, containment_root)
        os.replace(temp_path, target)
    except BaseException:
        Path(temp_path).unlink(missing_ok=True)
        raise
    sync_directory_after_change(directory)


def sync_directory_after_change(directory: Path) -> None:
    """替换或删除之后把目录项持久化（平台不支持目录 fsync 时什么也不做，见 ``HostPlatform.sync_directory``）。

    此时文件本身已经替换 / 删除成功，同步失败不回滚、不算写入失败，只把持久化间隙记进日志。

    参数:
        directory: 发生增删改的目录。

    返回:
        无。

    异常:
        无；平台不支持或同步失败都只记警告日志。

    副作用:
        打开并 fsync 目录（仅在平台支持时），失败时写一条 ``directory_sync_failed`` 警告日志。
    """

    try:
        HostPlatform.current().sync_directory(directory)
    except OSError as exc:
        log.warning(
            "directory_sync_failed",
            extra={
                "msg": "文件已替换或删除，但目录同步失败",
                "data": {"directory": str(directory), "error_type": type(exc).__name__},
            },
        )


def atomic_write_text(
    path: Path,
    content: str,
    *,
    containment_root: Path | None = None,
) -> None:
    """把文本原子写入目标路径，按目标文件既有 BOM/CRLF 保留格式。

    参数:
        path: 已解析到项目根内的目标文件路径。
        content: 待写入的文本内容，写入前按目标文件既有行尾与 BOM 归一。
        containment_root: 可选的写边界根目录；提供时在建目录后和替换前重新校验。

    返回:
        无。

    异常:
        OSError: 当目录创建或文件写入失败时向上抛出。

    副作用:
        在 ``path`` 同目录创建临时文件并通过 ``os.replace`` 原子替换为目标；
        必要时创建父目录。
    """

    target = Path(path)
    target_bom = False
    target_eol: str = "\n"
    if target.exists():
        with target.open("rb") as file:
            sample = file.read(8192).decode("utf-8", errors="replace")
        target_bom = _has_bom(sample)
        target_eol = detect_line_ending(sample)
    else:
        # 新建文件按 content 自身检测 BOM/CRLF 保留（方案 4.2）。
        target_bom = _has_bom(content)
        target_eol = detect_line_ending(content)

    text = content.replace("\r\n", "\n")
    text = text.replace("\n", target_eol)
    if target_bom and not text.startswith(Constant.Text.UTF8_BOM):
        text = Constant.Text.UTF8_BOM + text
    elif not target_bom and text.startswith(Constant.Text.UTF8_BOM):
        text = text[1:]
    atomic_write_bytes(target, text.encode("utf-8"), containment_root=containment_root)


def _assert_contained(path: Path, containment_root: Path | None) -> None:
    """确认 ``path``（解析链接与 ``..`` 后）仍在 containment 根内；为 None 时跳过。

    建目录前、写临时文件后、替换前各确认一次，挡住期间被换成指向根外的链接。尚不存在的尾部按最近
    存在的祖先判定，所以建目录前也能判；判定按文件身份，大小写与 firmlink 写法不影响结论。

    异常:
        OSError(EPERM): 越出根目录、根无法访问或根所在卷不提供文件号。
    """

    if containment_root is None:
        return
    try:
        inside = RootDirectory.at(containment_root).contains(path)
    except OSError as exc:
        raise OSError(errno.EPERM, f"write path escaped containment root: {path}") from exc
    if not inside:
        raise OSError(errno.EPERM, f"write path escaped containment root: {path}")


def detect_line_ending(text: str) -> str:
    """检测文本使用的行尾风格。

    参数:
        text: 待检测文本。

    返回:
        含回车换行则为 ``"\\r\\n"``，否则为 ``"\\n"``。

    异常:
        无。

    副作用:
        无。
    """

    return "\r\n" if "\r\n" in text else "\n"


def _has_bom(text: str) -> bool:
    """文本首部是否带 UTF-8 BOM。"""

    return text.startswith(Constant.Text.UTF8_BOM)
