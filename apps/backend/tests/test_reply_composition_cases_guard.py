"""编排样例守卫：前端测试据以核对夹具编排的样例与后端规则一致（见 ``scripts/export_reply_composition_cases.py``）。"""

from __future__ import annotations

import importlib.util
from pathlib import Path

import pytest

from app.common.config.configuration import get_tool_registry

_SCRIPT = Path(__file__).resolve().parents[1] / "scripts" / "export_reply_composition_cases.py"


@pytest.mark.usefixtures("backend_env")
def test_exported_cases_match_the_backend_rule() -> None:
    spec = importlib.util.spec_from_file_location("export_reply_composition_cases", _SCRIPT)
    assert spec is not None and spec.loader is not None
    script = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(script)
    assert script.CASES_PATH.read_text(encoding="utf-8") == script.render_cases(get_tool_registry()), (
        "reply-composition-cases.json 与后端规则不一致：在 apps/backend 下运行 "
        "uv run python scripts/export_reply_composition_cases.py"
    )
