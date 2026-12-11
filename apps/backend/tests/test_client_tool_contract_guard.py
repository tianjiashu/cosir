"""客户端工具契约守卫：导出文件与后端定义一致。

契约（参数 schema 与图片上限）只有后端一份来源，``contract.json`` 是生成物；改了参数模型、``CLIENT_TOOLS`` 或图片上限
而没有重新导出，就在这里失败。桌面端实现了契约里的每个工具由 ``client-tool-registry.test.ts`` 核对。
"""

from __future__ import annotations

import importlib.util
from pathlib import Path
from types import ModuleType

_EXPORT_SCRIPT = Path(__file__).resolve().parents[1] / "scripts" / "export_client_tool_contract.py"


def _export_script() -> ModuleType:
    spec = importlib.util.spec_from_file_location("export_client_tool_contract", _EXPORT_SCRIPT)
    assert spec is not None and spec.loader is not None
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


def test_exported_contract_matches_the_backend_definitions() -> None:
    script = _export_script()
    committed = script.CONTRACT_PATH.read_text(encoding="utf-8")
    assert committed == script.render_contract(), (
        "client-tools/contract.json 与后端定义不一致：在 apps/backend 下运行 "
        "uv run python scripts/export_client_tool_contract.py"
    )
