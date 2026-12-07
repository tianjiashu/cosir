"""系统级 ``.cosir/attachments`` 图片库：全部会话共用，按内容寻址、永久保留，不使用数据库表。

布局：

- ``<asset_id>.<ext>`` 是视图，即给模型与界面看的规范化图片；资源 id 由原件和视图的字节摘要共同确定。
- ``originals/<asset_id>.<ext>`` 是这份视图的原件：只在视图与原始字节不同（缩放、转正、转码）且入口手里
  有原始字节（上传、工具内存图片）时才存。用资源 id 命名，「视图的原件在哪」由文件名推出，不建对应表。
  ``read_file`` 读本机图片时原件就是那个文件，不另存。不同原件即使规范化出相同视图，也不共用资源 id。

Agent 对整个目录只读（``ProtectedPaths``；沙箱终端同一份例外）：原件因此不会被改，要处理就复制到会话
临时目录。不按会话隔离：会话临时目录本来就跨会话可读，这里都是用户自己发过的图。
"""

from __future__ import annotations

import contextlib
import hashlib
import os
import stat
from dataclasses import dataclass
from pathlib import Path
from uuid import uuid4

from fastapi import UploadFile

from app.common.config.constant import Constant
from app.common.config.logging.logger import log
from app.common.host_platform import HostPlatform
from app.common.path.system_cosir import system_attachments_dir
from app.models.message_context.message_metadata.user_message_metadata import InputImage
from app.service.attachment.image_normalizer import (
    ImageCrop,
    ImageNormalizationError,
    NormalizedImage,
    StoredImage,
    normalize_image,
    upright_size,
)

_ORIGINALS_DIR_NAME = "originals"


@dataclass(frozen=True, slots=True)
class AttachmentDescriptor:
    """图片上传和内容接口返回的附件元数据。``locator`` 是 Transport 里的图片定位（只带 asset id）。"""

    asset_id: str
    name: str
    content_type: str
    byte_size: int
    width: int
    height: int
    locator: str
    status: str


@dataclass(frozen=True, slots=True)
class SavedImage:
    """工具产出图片的发布结果。

    ``name`` 是视图文件名（``<asset_id>.<ext>``），模型请求里的图片定位符用它（见 ``vision_input``）；
    ``source`` 是全分辨率、Agent 可读的那份文件（存档的原件、``read_file`` 读的文件本身，或没变过时的视图）；
    ``downscaled_from`` 是按最长边上限缩小前的尺寸（没缩为 ``None``；见 ``NormalizedImage``）。
    """

    descriptor: AttachmentDescriptor
    name: str
    source: Path
    downscaled_from: tuple[int, int] | None


@dataclass(frozen=True, slots=True)
class _Published:
    descriptor: AttachmentDescriptor
    target: Path
    normalized: NormalizedImage


class AttachmentService:
    """管理系统级图片库的发布与解析；不依赖会话、Run 或工作区。

    上传不建立任何消息引用。附件一旦发布便永久保留，不因 Composer、Run、Session 或工作区的变化而删除。
    全部方法都是同步阻塞 IO（图片规范化还吃 CPU），只在线程池或工具线程调用。
    """

    @staticmethod
    def _is_link(path: Path) -> bool:
        """符号链接，或 Windows 的目录 reparse point（junction 等）：附件目录与文件都不跟随它们。"""

        return path.is_symlink() or HostPlatform.current().is_directory_reparse_point(path)

    @classmethod
    def _real_directory(cls, path: Path) -> Path:
        """确保目录存在且是普通目录（不是链接）：库里的文件按名字推导位置，目录被换成链接就会读写到别处。"""

        if not path.exists() and not cls._is_link(path):
            try:
                path.mkdir(parents=True, exist_ok=True)
            except OSError as exc:
                raise ImageNormalizationError(
                    "ATTACHMENT_STORAGE_UNAVAILABLE", "附件存储目录不可用"
                ) from exc
        if cls._is_link(path) or not path.is_dir():
            raise ImageNormalizationError("ATTACHMENT_STORAGE_UNAVAILABLE", "附件存储目录不可用")
        return path

    def _directory(self) -> Path:
        """附件库根目录（按需创建）；原件子目录随之建好，发布原件时不必再判断。"""

        directory = self._real_directory(system_attachments_dir())
        self._real_directory(directory / _ORIGINALS_DIR_NAME)
        return directory

    @staticmethod
    def _safe_asset_id(asset_id: str) -> str:
        if not Constant.Attachment.ASSET_ID.fullmatch(asset_id):
            raise ImageNormalizationError("ATTACHMENT_NOT_FOUND", "附件不存在")
        return asset_id

    @classmethod
    def _first_file(cls, directory: Path, asset_id: str) -> Path | None:
        """目录里以 ``<asset_id>.`` 开头的普通文件（不跟随链接）；没有为 ``None``。"""

        for path in sorted(directory.glob(f"{asset_id}.*")):
            if cls._is_link(path):
                raise ImageNormalizationError(
                    "ATTACHMENT_STORAGE_UNAVAILABLE", "附件存储目录不可用"
                )
            if path.is_file():
                return path
        return None

    def upload(self, file: UploadFile) -> AttachmentDescriptor:
        """校验、规范化并幂等保存一张图片（JPEG/PNG/GIF/WebP 原样，其余位图转码）。

        原始流先写成库里的临时文件，再交给发布内核；视图与原始字节不同时，原始字节留作原件。
        读的是上传文件底层的同步文件对象，由同步路由放进线程池调用。

        异常:
            ``ImageNormalizationError``: 文件过大、内容不是有效图片、格式不支持、规范化后文件过大或附件目录不可用。
        """

        directory = self._directory()
        raw = directory / f".{uuid4().hex}.raw.part"
        raw_created = False
        total = 0
        try:
            with raw.open("xb") as output:
                raw_created = True
                while chunk := file.file.read(1024 * 1024):
                    total += len(chunk)
                    if total > Constant.Attachment.MAX_UPLOAD_BYTES:
                        raise ImageNormalizationError("ATTACHMENT_FILE_TOO_LARGE", "附件文件过大")
                    output.write(chunk)
            published = self._publish(directory, raw, file.filename, total)
            self._keep_original(directory, raw, published)
            return published.descriptor
        except OSError as exc:
            raise ImageNormalizationError(
                "ATTACHMENT_STORAGE_UNAVAILABLE", "附件存储目录不可用"
            ) from exc
        finally:
            if raw_created:
                raw.unlink(missing_ok=True)
            file.file.close()

    def save_image(self, data: bytes, name: str) -> SavedImage:
        """工具在内存里产出的图片（浏览器截图、MCP 结果）按与上传完全相同的规则规范化并幂等发布。

        本机已有的图片文件走 :meth:`import_image`。视图与原始字节不同时原始字节留作原件，``source`` 指向它。

        异常:
            ``ImageNormalizationError``: 图片过大、不是有效图片或附件目录不可用。
        """

        if len(data) > Constant.Attachment.MAX_UPLOAD_BYTES:
            raise ImageNormalizationError("ATTACHMENT_FILE_TOO_LARGE", "附件文件过大")
        directory = self._directory()
        raw = directory / f".{uuid4().hex}.raw.part"
        try:
            raw.write_bytes(data)
            published = self._publish(directory, raw, name, len(data))
            return self._saved(published, self._keep_original(directory, raw, published))
        except OSError as exc:
            raise ImageNormalizationError(
                "ATTACHMENT_STORAGE_UNAVAILABLE", "附件存储目录不可用"
            ) from exc
        finally:
            raw.unlink(missing_ok=True)

    def import_image(self, source: Path, crop: ImageCrop | None = None) -> SavedImage:
        """本机已有的图片文件（如 ``read_file`` 读到的）按上传规则规范化并幂等发布；``crop`` 只取其中一块。

        源文件只读、直接作为规范化输入，它本身就是原件，``source`` 指向它、不另存。同一份内容重复导入得到
        同一个 asset；把缩过的视图当作源文件导入时，它是另一份原件，得到自己的资源身份。

        异常:
            ``ImageNormalizationError``: 文件不存在或不可读（``ATTACHMENT_NOT_FOUND``）、不是普通文件
                （``ATTACHMENT_NOT_A_FILE``）、过大、不是有效图片、区域越界（``IMAGE_REGION_OUT_OF_BOUNDS``）
                或附件目录不可用。
        """

        try:
            source_stat = source.stat()
        except OSError as exc:
            raise ImageNormalizationError("ATTACHMENT_NOT_FOUND", "图片文件不存在或不可读") from exc
        if not stat.S_ISREG(source_stat.st_mode):
            raise ImageNormalizationError("ATTACHMENT_NOT_A_FILE", "路径不是普通文件")
        if source_stat.st_size > Constant.Attachment.MAX_UPLOAD_BYTES:
            raise ImageNormalizationError("ATTACHMENT_FILE_TOO_LARGE", "附件文件过大")
        directory = self._directory()
        try:
            published = self._publish(directory, source, source.name, source_stat.st_size, crop)
        except OSError as exc:
            raise ImageNormalizationError(
                "ATTACHMENT_STORAGE_UNAVAILABLE", "附件存储目录不可用"
            ) from exc
        return self._saved(published, source)

    @staticmethod
    def _saved(published: _Published, source: Path) -> SavedImage:
        return SavedImage(
            descriptor=published.descriptor,
            name=published.target.name,
            source=source,
            downscaled_from=published.normalized.downscaled_from,
        )

    def _publish(
        self,
        directory: Path,
        source: Path,
        name: str | None,
        source_bytes: int,
        crop: ImageCrop | None = None,
    ) -> _Published:
        """发布内核：规范化源文件，以原件与视图的配对身份原子发布到库里。

        三个入口共用这里，图片规则只有这一份。``source`` 只读；调用方负责清理自己建的临时源文件，规范化
        产物由这里清理。临时文件直接放在库根目录（``.<uuid>.*.part``）：硬链接发布要求与正式文件同一文件
        系统，而点开头的 ``.part`` 名永远不匹配 ``ASSET_FILE``，不会被当成附件。
        """

        normalized_tmp = directory / f".{uuid4().hex}.normalized.part"
        try:
            normalized = normalize_image(source, normalized_tmp, crop)
            if normalized.byte_size > Constant.Attachment.MAX_IMAGE_BYTES:
                raise ImageNormalizationError("ATTACHMENT_FILE_TOO_LARGE", "规范化后的图片过大")
            asset_id = self._asset_id(source, normalized.path)
            target = directory / f"{asset_id}.{normalized.target_format}"
            # Hard-link 是不覆盖发布：并发发布相同原件与视图配对时只保留一个正式文件。
            with contextlib.suppress(FileExistsError):
                os.link(normalized.path, target)
        finally:
            normalized_tmp.unlink(missing_ok=True)
        if self._first_file(directory, asset_id) != target:
            raise ImageNormalizationError("ATTACHMENT_STORAGE_UNAVAILABLE", "附件存储目录不可用")
        descriptor = AttachmentDescriptor(
            asset_id=asset_id,
            name=name or target.name,
            content_type=normalized.content_type,
            byte_size=normalized.byte_size,
            width=normalized.width,
            height=normalized.height,
            locator=f"cosir-attachment://{asset_id}",
            status="ready",
        )
        log.info(
            "attachment_uploaded",
            extra={
                "msg": "图片附件已规范化并按原件与视图的配对摘要保存",
                "data": {
                    "asset_id": asset_id,
                    "source_bytes": source_bytes,
                    "stored_bytes": normalized.byte_size,
                    "width": normalized.width,
                    "height": normalized.height,
                    "downscaled_from": normalized.downscaled_from,
                    "cropped": crop is not None,
                },
            },
        )
        return _Published(descriptor=descriptor, target=target, normalized=normalized)

    @staticmethod
    def _asset_id(source: Path, view: Path) -> str:
        """固定顺序组合两份 32 字节摘要：有损规范化不是一一映射，不能仅凭视图认原件。"""

        digest = hashlib.sha256()
        for path in (source, view):
            with path.open("rb") as stream:
                digest.update(hashlib.file_digest(stream, "sha256").digest())
        return digest.hexdigest()

    def _keep_original(self, directory: Path, raw: Path, published: _Published) -> Path:
        """持有原始字节的入口发布后调用：视图与原始字节不同就把原始字节存成原件，返回 Agent 该读的全分辨率文件。

        视图没重编码时它就是原始字节本身，不存第二份。原件以配对资源 id 命名、按硬链接不覆盖发布：
        同 id 已包含同一份原始字节，复用不会串到另一份原件。
        """

        if not published.normalized.reencoded:
            return published.target
        asset_id = published.descriptor.asset_id
        original = (
            directory / _ORIGINALS_DIR_NAME / f"{asset_id}.{published.normalized.source_format}"
        )
        existing = self._first_file(directory / _ORIGINALS_DIR_NAME, asset_id)
        if existing is not None:
            return existing
        with contextlib.suppress(FileExistsError):
            os.link(raw, original)
        return original

    def resolve_content(self, asset_id: str) -> tuple[Path, str]:
        """返回视图文件及其 MIME 类型，不重新解析图片内容。"""

        stored = self._stored_image(asset_id)
        return stored.path, stored.content_type

    def _stored_image(self, asset_id: str) -> StoredImage:
        """解析一个已发布的视图，不触发 Pillow 解析或格式转换。"""

        path = self._first_file(self._directory(), self._safe_asset_id(asset_id))
        match = None if path is None else Constant.Attachment.ASSET_FILE.fullmatch(path.name)
        if path is None or match is None:
            raise ImageNormalizationError("ATTACHMENT_NOT_FOUND", "附件不存在")
        content_type = Constant.Attachment.CONTENT_TYPES[match.group("extension")]
        return StoredImage(path=path, content_type=content_type, byte_size=path.stat().st_size)

    def resolve_input_images(self, asset_ids: list[str]) -> list[InputImage]:
        """校验一条用户输入的图片聚合限制，返回每张图的视图文件名、原图路径与原图转正后的尺寸。

        单张图片的格式、内容、尺寸和单文件大小在上传阶段已经完成；这里只处理这条输入的张数与总字节，
        读原图文件头取尺寸，不执行规范化。

        异常:
            ImageNormalizationError: 图片数量或总大小超限、资源不存在，或附件存储目录不可用。
        """

        if len(asset_ids) > Constant.Attachment.MAX_IMAGES_PER_INPUT:
            raise ImageNormalizationError("ATTACHMENT_TOO_MANY_IMAGES", "图片数量超过统一输入限制")
        originals = self._directory() / _ORIGINALS_DIR_NAME
        total_bytes = 0
        images: list[InputImage] = []
        for asset_id in asset_ids:
            stored = self._stored_image(asset_id)
            total_bytes += stored.byte_size
            source = self._first_file(originals, asset_id) or stored.path
            width, height = upright_size(source)
            images.append(
                InputImage(name=stored.path.name, source=str(source), width=width, height=height)
            )
        if total_bytes > Constant.Attachment.INPUT_TOTAL_MAX_BYTES:
            raise ImageNormalizationError(
                "ATTACHMENT_REQUEST_TOO_LARGE", "图片总大小超过统一输入限制"
            )
        return images

    def resolve_for_model(self, name: str) -> StoredImage:
        """按视图文件名（context 里的图片定位符）解析视图，不重复执行图片策略校验。"""

        match = Constant.Attachment.ASSET_FILE.fullmatch(name)
        if match is None:
            raise ImageNormalizationError("ATTACHMENT_NOT_FOUND", "运行引用的图片不存在")
        stored = self._stored_image(match.group("asset_id"))
        if stored.path.name != name:
            raise ImageNormalizationError("ATTACHMENT_NOT_FOUND", "运行引用的图片不存在")
        return stored


__all__ = ["AttachmentDescriptor", "AttachmentService", "SavedImage"]
