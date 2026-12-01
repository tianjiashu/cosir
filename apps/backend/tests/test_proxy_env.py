"""后端对外请求的代理决定（``app.utils.http_proxy``）：开关、系统代理、不走代理的例外、直连真的直连。

不读真实系统代理：``urllib.request.getproxies`` / ``proxy_bypass`` 都打桩。守住的事实：

- 「使用系统代理」开着才用系统代理（https 优先），关着或系统没代理即直连；
- 本机回环与系统的不走代理例外（含 ``NO_PROXY``）直连——显式 ``proxy=`` 会绕过 httpx 自己的例外判断；
- 直连时环境变量里的 ``HTTPS_PROXY`` 也不生效（只传 ``proxy=None`` 时 httpx 仍会用它）；
- ``ProxyHttpClient`` 判断变了才重建，判断不变时复用；
- MCP 远程服务的客户端走同一条判断。
"""

from __future__ import annotations

import urllib.request

import httpx
import pytest

from app.config.settings import Settings
from app.tools.mcp import client as mcp_client
from app.utils import http_proxy
from app.utils.http_proxy import ProxyHttpClient, build_proxy_async_client, proxy_for, system_proxy

SYSTEM = {"https": "http://127.0.0.1:1082", "http": "http://127.0.0.1:1083"}


@pytest.fixture
def os_proxy(monkeypatch: pytest.MonkeyPatch) -> dict[str, str]:
    proxies = dict(SYSTEM)
    monkeypatch.setattr(urllib.request, "getproxies", lambda: proxies)
    monkeypatch.setattr(urllib.request, "proxy_bypass", lambda host: host.endswith(".corp"))
    monkeypatch.setattr(Settings, "USE_SYSTEM_PROXY", True)
    return proxies


def test_switch_on_uses_the_system_proxy_https_first(os_proxy: dict[str, str]) -> None:
    assert system_proxy() == "http://127.0.0.1:1082"
    del os_proxy["https"]
    assert proxy_for("https://api.firecrawl.dev/v2") == "http://127.0.0.1:1083"


def test_switch_off_or_no_system_proxy_goes_direct(
    os_proxy: dict[str, str], monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setattr(Settings, "USE_SYSTEM_PROXY", False)
    assert proxy_for("https://api.anthropic.com") is None
    monkeypatch.setattr(Settings, "USE_SYSTEM_PROXY", True)
    os_proxy.clear()
    assert proxy_for("https://api.anthropic.com") is None


@pytest.mark.parametrize(
    "url",
    [
        "http://localhost:11434/v1",
        "http://127.0.0.1:8000",
        "http://[::1]:9000",
        "https://git.corp/x",
    ],
)
def test_loopback_and_bypassed_hosts_go_direct(os_proxy: dict[str, str], url: str) -> None:
    assert proxy_for(url) is None


def test_direct_really_ignores_proxy_environment_variables(
    os_proxy: dict[str, str], monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setattr(Settings, "USE_SYSTEM_PROXY", False)
    monkeypatch.setenv("HTTPS_PROXY", "http://127.0.0.1:9")
    monkeypatch.setenv("HTTP_PROXY", "http://127.0.0.1:9")
    client = build_proxy_async_client("https://api.anthropic.com")
    transport = client._transport_for_url(httpx.URL("https://api.anthropic.com/v1"))
    assert transport is client._transport, "直连时不能挂上环境变量里的代理"


def test_proxy_http_client_rebuilds_only_when_the_decision_changes(
    os_proxy: dict[str, str], monkeypatch: pytest.MonkeyPatch
) -> None:
    holder = ProxyHttpClient()
    first = holder.get("https://api.firecrawl.dev", timeout=5)
    assert holder.get("https://api.firecrawl.dev", timeout=5) is first
    monkeypatch.setattr(Settings, "USE_SYSTEM_PROXY", False)
    second = holder.get("https://api.firecrawl.dev", timeout=5)
    assert second is not first and first.is_closed
    holder.close()


def test_mcp_remote_clients_follow_the_same_decision(
    os_proxy: dict[str, str], monkeypatch: pytest.MonkeyPatch
) -> None:
    seen: list[str] = []
    real = http_proxy.build_proxy_async_client

    def spy(url: str, **kwargs: object) -> httpx.AsyncClient:
        seen.append(url)
        return real(url, **kwargs)  # type: ignore[arg-type]

    monkeypatch.setattr(mcp_client, "build_proxy_async_client", spy)
    client = mcp_client._http_client_for("https://mcp.deepwiki.com/mcp")(headers={"X": "1"})
    assert seen == ["https://mcp.deepwiki.com/mcp"]
    assert client.timeout.read == 300.0


def test_the_settings_switch_takes_effect_without_a_restart(os_proxy: dict[str, str]) -> None:
    from app.service.configuration.environment.configuration import EnvironmentChange
    from app.service.configuration.environment.configuration_service import (
        EnvironmentConfigurationService,
    )

    service = EnvironmentConfigurationService()
    field = next(item for item in service.read() if item["name"] == "USE_SYSTEM_PROXY")
    assert (field["group_id"], field["component"], field["default"]) == (
        "network",
        "checkbox",
        True,
    )
    service.update(
        {"USE_SYSTEM_PROXY": EnvironmentChange("replace", False)}, reload_after_write=True
    )
    assert Settings.USE_SYSTEM_PROXY is False and proxy_for("https://api.anthropic.com") is None
    service.update(
        {"USE_SYSTEM_PROXY": EnvironmentChange("replace", True)}, reload_after_write=True
    )
    assert proxy_for("https://api.anthropic.com") == "http://127.0.0.1:1082"
