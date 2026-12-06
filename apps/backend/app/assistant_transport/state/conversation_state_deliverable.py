"""交付记录的 wire 投影与写入侧校验：工具 part 上的 ``deliverables`` 字段。

事实源是结果行 metadata 的 ``facts.deliverables``（``app.models.deliverable_file``）；这里只把它转成驼峰的 wire 形状，
并在快照写入侧精确校验，前端严格校验是同一份契约。snapshot 顶层的产出清单条目与它同一形状，清单本身见
``conversation_state_output``。
"""

from collections.abc import Sequence
from typing import get_args

from app.assistant_transport.state.conversation_state_part import ConversationDeliverable
from app.assistant_transport.state.wire_shape import (
    as_shape,
    require_int,
    require_list,
    require_one_of,
    require_str,
)
from app.models.deliverable_file import Deliverable, DeliveredDirectory, DeliveredFile
from app.models.enums.file_kind import FileKind

_KINDS: frozenset[str] = frozenset(get_args(FileKind))
_FIELDS_BY_TYPE: dict[str, frozenset[str]] = {
    "file": frozenset({"workspacePath", "absolutePath", "kind", "size", "width", "height"}),
    "directory": frozenset({"workspacePath", "absolutePath"}),
    "url": frozenset({"url"}),
}


def project_deliverables(items: Sequence[Deliverable]) -> list[ConversationDeliverable]:
    """交付记录的 wire 形状；``key`` 由值对象算出，前端去重只比较它。"""

    projected: list[ConversationDeliverable] = []
    for item in items:
        entry = ConversationDeliverable(type=item.type, key=item.key, caption=item.caption)
        if isinstance(item, DeliveredFile | DeliveredDirectory):
            entry["workspacePath"] = item.workspace_path
            entry["absolutePath"] = item.absolute_path
            if isinstance(item, DeliveredFile):
                entry["kind"] = item.kind
                entry["size"] = item.size
                entry["width"] = item.width
                entry["height"] = item.height
        else:
            entry["url"] = item.url
        projected.append(entry)
    return projected


def validate_deliverables(value: object) -> None:
    """精确校验一组交付记录形状的条目（工具 part 上的 ``deliverables``、产出清单）：每项的字段集合随 ``type`` 而定。

    异常:
        ValueError: 不满足契约。
    """

    for raw in require_list(value, "snapshot tool deliverables"):
        item = as_shape(raw, ConversationDeliverable, "snapshot deliverable")
        require_one_of(item["type"], frozenset(_FIELDS_BY_TYPE), "snapshot deliverable type")
        require_str(item["key"], "snapshot deliverable key")
        require_str(item["caption"], "snapshot deliverable caption", nullable=True)
        extra = set(item) - {"type", "key", "caption"}
        if extra != _FIELDS_BY_TYPE[item["type"]]:
            raise ValueError(f"snapshot deliverable fields do not match type {item['type']}")
        if item["type"] == "url":
            require_str(item["url"], "snapshot deliverable url")
            continue
        require_str(item["workspacePath"], "snapshot deliverable workspacePath", nullable=True)
        require_str(item["absolutePath"], "snapshot deliverable absolutePath")
        if item["type"] == "file":
            require_one_of(item["kind"], _KINDS, "snapshot deliverable kind")
            require_int(item["size"], "snapshot deliverable size", minimum=0)
            require_int(item["width"], "snapshot deliverable width", minimum=1, nullable=True)
            require_int(item["height"], "snapshot deliverable height", minimum=1, nullable=True)
