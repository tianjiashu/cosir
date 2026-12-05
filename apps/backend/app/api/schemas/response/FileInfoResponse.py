"""文件元信息投影；与领域 FileInfo 对应。"""

from pydantic import BaseModel

from app.service.file_browser.file_models import FileInfo


class FileInfoResponse(BaseModel):
    path: str
    name: str
    size: int
    modified_ns: int
    version: str
    kind: str
    mime: str
    encoding: str | None
    width: int | None
    height: int | None
    system_preview: bool

    @classmethod
    def from_domain(cls, info: FileInfo) -> "FileInfoResponse":
        return cls(
            path=info.path,
            name=info.name,
            size=info.size,
            modified_ns=info.modified_ns,
            version=info.version,
            kind=info.kind,
            mime=info.mime,
            encoding=info.encoding,
            width=info.width,
            height=info.height,
            system_preview=info.system_preview,
        )
