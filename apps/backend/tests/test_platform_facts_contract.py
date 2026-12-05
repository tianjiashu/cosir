"""跨语言平台事实的镜像核对：``platform-facts.json`` 与后端 ``HostPlatform`` 必须说同一件事。

JSON 是构建脚本与 TypeScript 宿主的事实源（``apps/desktop/electron/shared/host-platform/platform-facts.json``）；
后端不读它（打包后的后端不带前端源码），所以同一事实在 Python 里另写了一份，由这里逐平台核对，改一边漏一边即失败。
只核对两种语言都有的事实；``appBundleDepth`` 只有宿主与脚本用，不在此列。
"""

from __future__ import annotations

import json
from pathlib import Path

import pytest

from app.host_platform.host_platform import HostPlatform

_FACTS = Path(__file__).resolve().parents[2] / "desktop" / "electron" / "shared" / "host-platform" / "platform-facts.json"
_PLATFORMS: dict[str, dict[str, object]] = json.loads(_FACTS.read_text(encoding="utf-8"))["platforms"]


def test_json_covers_exactly_the_backend_platforms() -> None:
    assert set(_PLATFORMS) == {"darwin", "linux", "win32"}
    for platform_id in _PLATFORMS:
        assert HostPlatform.of(platform_id).id == platform_id


@pytest.mark.parametrize("platform_id", sorted(_PLATFORMS))
def test_shared_facts_match_backend_host_platform(platform_id: str) -> None:
    facts = _PLATFORMS[platform_id]
    platform = HostPlatform.of(platform_id)
    assert platform.executable_suffix == facts["executableSuffix"]
    assert platform.case_sensitive == facts["pathCaseSensitive"]
