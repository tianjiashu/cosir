"""原子写与文本格式检测（通用文件工具）。

本模块只负责把文本安全落盘与检测其格式特征，不解析任何业务语义；文件工具与
工具输出预算共用。

设计边界：
- ``atomic_write_text``：同目录临时文件 + ``os.replace`` 原子替换，避免进程
  崩溃留下半写文件；按目标文件既有 BOM/CRLF 保留行尾与 BOM，避免 Windows
  文件被 LF 化。
- ``detect_line_ending`` / ``detect_bom``：检测文本行尾与 BOM。
"""

import errno
import os
import tempfile
from pathlib import Path

from app.common.config.constant import Constant
from app.common.config.logging.logger import log
from app.common.host_platform import HostPlatform
from app.common.path.file_identity import RootDirectory


def atomic_write_text(
    path: Path,
    content: str,
    *,
    preserve_eol: bool = True,
    containment_root: Path | None = None,
) -> None:
    """把文本原子写入目标路径，保留目标文件既有 BOM/CRLF。

    参数:
        path: 已解析到项目根内的目标文件路径。
        content: 待写入的文本内容。
        preserve_eol: 是否按目标文件既有行尾/BOM 保留格式；为 False 时原样写入。
        containment_root: 可选的写边界根目录；提供时会在建目录后和替换前重新校验。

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
        target_bom = detect_bom(sample) is not None
        target_eol = detect_line_ending(sample)
    else:
        # 新建文件按 content 自身检测 BOM/CRLF 保留（方案 4.2）。
        target_bom = content.startswith(Constant.Text.UTF8_BOM)
        target_eol = detect_line_ending(content)

    if preserve_eol:
        text = content.replace("\r\n", "\n")
        text = text.replace("\n", target_eol)
        if target_bom and not text.startswith(Constant.Text.UTF8_BOM):
            text = Constant.Text.UTF8_BOM + text
        elif not target_bom and text.startswith(Constant.Text.UTF8_BOM):
            text = text[1:]
        content_out = text
    else:
        content_out = content

    directory = target.parent
    _assert_contained(directory, containment_root)
    directory.mkdir(parents=True, exist_ok=True)
    _assert_contained(target, containment_root)
    file_descriptor, temp_path = tempfile.mkstemp(dir=str(directory), prefix=".tmp_write_")
    try:
        with os.fdopen(file_descriptor, "w", encoding="utf-8", newline="") as file:
            file.write(content_out)
            # 落盘前把用户态缓冲与页缓存刷到磁盘：否则 os.replace 只替换目录项，
            # 进程崩溃/断电时可能只留下空壳或半写文件，违背原子写语义（P1-12）。
            file.flush()
            os.fsync(file.fileno())
        _assert_contained(target, containment_root)
        os.replace(temp_path, target)
    except BaseException:
        if os.path.exists(temp_path):
            os.unlink(temp_path)
        raise
    # 目录项持久化：临时文件本身的 fsync 已保证内容完整，替换目录项丢失的最坏结果是恢复旧文件而非半写文件；
    # 同步失败时替换已经成功，不回滚、不报写入失败，只记日志（同 ``configuration.file_store``）。
    try:
        HostPlatform.current().sync_directory(directory)
    except OSError as exc:
        log.warning(
            "atomic_write_directory_fsync_failed",
            extra={
                "msg": "文件已替换，但目录同步失败",
                "data": {"directory": str(directory), "error_type": type(exc).__name__},
            },
        )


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


def detect_bom(text: str) -> bytes | None:
    """检测文本首部的 UTF-8 BOM。

    参数:
        text: 待检测文本。

    返回:
        检测到 UTF-8 BOM 时返回其字节序列 ``b"\\xef\\xbb\\xbf"``，否则返回 None。

    异常:
        无。

    副作用:
        无。
    """

    if text.startswith(Constant.Text.UTF8_BOM):
        return Constant.Text.UTF8_BOM_BYTES
    return None
