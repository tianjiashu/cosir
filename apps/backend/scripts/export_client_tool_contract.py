"""导出客户端工具契约：客户端（桌面宿主）据以校验参数、决定出图大小的唯一文件。

内容全部来自后端：``tools`` 是 ``CLIENT_TOOLS`` 每个工具的参数 JSON Schema（键为工具名，来源是 Pydantic 参数
模型），``image_max_side_px`` 是附件图片的最长边上限（客户端出图不超过它，入库就不再缩，图上的像素才能当坐标用）。
时限不在这里：它随每次请求带去。改了其中任何一项后重新运行本脚本，``tests/test_client_tool_contract_guard.py``
会在导出文件过期时失败。

用法（在 apps/backend 下）::

    uv run python scripts/export_client_tool_contract.py
"""

import json
import sys
from pathlib import Path
from typing import Any

BACKEND_ROOT = Path(__file__).resolve().parent.parent
if str(BACKEND_ROOT) not in sys.path:
    sys.path.insert(0, str(BACKEND_ROOT))

# 先装载 app.models：直接从 app.core.tool.schemas 进入会撞上存量的循环导入
# （schemas → tool_observation → app.models → … → tool_batch → schemas）。
import app.models  # noqa: E402, F401
from app.common.config.constant import Constant  # noqa: E402
from app.tools.tool_models.call_intent import INTENT_FIELD  # noqa: E402
from app.tools.tool_registration import CLIENT_TOOLS  # noqa: E402

CONTRACT_PATH = (
    BACKEND_ROOT.parent / "desktop" / "electron" / "main" / "client-tools" / "contract.json"
)


def _wire_shape(schema: Any) -> Any:
    """把每个对象的全部属性标为必填：工具照 ``model_dump()`` 原样发出，每个字段都在（未填的可选
    字段为 null），导出的 schema 描述的就是客户端实际收到的形状，客户端不必另补缺省值。"""

    if isinstance(schema, dict):
        shaped = {key: _wire_shape(value) for key, value in schema.items()}
        if isinstance(shaped.get("properties"), dict):
            shaped["required"] = sorted(shaped["properties"])
        return shaped
    if isinstance(schema, list):
        return [_wire_shape(item) for item in schema]
    return schema


def _sent_arguments(schema: dict[str, Any]) -> dict[str, Any]:
    """去掉调用意图：它只服务展示，工具不把它发给客户端。"""

    schema["properties"].pop(INTENT_FIELD, None)
    return schema


def render_contract() -> str:
    """导出文件的完整文本；键排序、保留非 ASCII，生成结果稳定，守卫测试按文本比较。"""

    contract = {
        "image_max_side_px": Constant.Attachment.MAX_IMAGE_SIDE_PX,
        "tools": {
            tool.name: _wire_shape(_sent_arguments(tool.args_model.model_json_schema()))
            for tool in CLIENT_TOOLS
        },
    }
    return json.dumps(contract, indent=2, sort_keys=True, ensure_ascii=False) + "\n"


def main() -> None:
    CONTRACT_PATH.write_text(render_contract(), encoding="utf-8")
    print(f"wrote {CONTRACT_PATH}")


if __name__ == "__main__":
    main()
