"""后端对外请求的代理决定（``app.common.http_proxy``）：开关、系统代理、不走代理的例外、直连真的直连。

不读真实系统代理：``urllib.request.getproxies`` / ``proxy_bypass`` 都打桩。守住的事实：

- 「使用系统代理」开着才用系统代理（https 优先），关着或系统没代理即直连；
- 本机回环与系统的不走代理例外（含 ``NO_PROXY``）直连——显式 ``proxy=`` 会绕过 httpx 自己的例外判断；
- 环境变量里的 ``HTTPS_PROXY`` 不生效（客户端显式给了选路 transport）；
- 每个请求按此刻的判断选路：复用中的客户端与 MCP 长连接跟上开关和系统代理的变化，切换不打断在途请求；
- 这次请求实际走的代理记在请求上（报错文案读它）。

真实请求的用例走本机实验台（``tests/proxy_lab``）：记账代理 + 后台 ASGI 服务。
"""

from __future__ import annotations

import asyncio
import threading
import time
import urllib.request

import httpx
import pytest

from app.common.config.settings import Settings
from app.common.http_proxy import (
    proxied_async_client,
    proxied_client,
    proxy_for,
    request_proxy,
    system_proxy,
)
from tests.proxy_lab import ProxyLab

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


def test_proxy_environment_variables_are_never_used(
    os_proxy: dict[str, str], monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setattr(Settings, "USE_SYSTEM_PROXY", False)
    monkeypatch.setenv("HTTPS_PROXY", "http://127.0.0.1:9")
    monkeypatch.setenv("HTTP_PROXY", "http://127.0.0.1:9")
    client = proxied_async_client()
    transport = client._transport_for_url(httpx.URL("https://api.anthropic.com/v1"))
    assert transport is client._transport, "环境变量里的代理不能挂上去"


@pytest.fixture
def lab(monkeypatch: pytest.MonkeyPatch):
    monkeypatch.setattr(Settings, "USE_SYSTEM_PROXY", True)
    lab = ProxyLab(monkeypatch)
    lab.use(lab.first)
    yield lab
    lab.close()


def test_a_reused_client_follows_a_proxy_change_without_breaking_requests_in_flight(
    lab: ProxyLab,
) -> None:
    """同一个客户端：慢请求在途时系统代理换了，在途的照常完成，之后的请求走新代理。"""

    async def slow(scope, receive, send):  # type: ignore[no-untyped-def]
        await asyncio.sleep(1.0)
        await send({"type": "http.response.start", "status": 200, "headers": []})
        await send({"type": "http.response.body", "body": b"ok"})

    url = f"http://api.repro.test:{lab.serve(slow)}/x"
    client = proxied_client(timeout=5)
    results: list[object] = []
    in_flight = threading.Thread(target=lambda: results.append(client.get(url).text))
    in_flight.start()
    while not lab.first.requests:
        time.sleep(0.02)
    lab.use(lab.second)
    later = client.get(url)
    in_flight.join()
    assert results == ["ok"] and later.text == "ok"
    assert len(lab.first.requests) == 1 and len(lab.second.requests) == 1
    assert request_proxy(later.request) == system_proxy()


def test_an_mcp_long_connection_follows_the_switch(lab: ProxyLab, tmp_path, monkeypatch) -> None:
    from mcp.server.fastmcp import FastMCP

    from app.service.configuration.extension_scope import ExtensionScope
    from app.service.configuration.mcp.configuration import MCPServerConfig, ScopedMCPServer
    from app.tools.mcp.connection_pool import MCPConnectionPool
    from app.common.path import system_cosir

    mcp = FastMCP("repro", stateless_http=True, json_response=True)

    @mcp.tool()
    def ping() -> str:
        return "pong"

    port = lab.serve(mcp.streamable_http_app())
    monkeypatch.setattr(system_cosir, "LOG_DIR", tmp_path / "logs")
    server = ScopedMCPServer(
        ExtensionScope.system(),
        MCPServerConfig(
            name="remote", transport="streamable_http", url=f"http://mcp.repro.test:{port}/mcp"
        ),
    )
    pool = MCPConnectionPool()
    try:
        pool.submit(pool.call_tool(server, "ping", {})).result(timeout=30)
        on_first = len(lab.first.requests)
        lab.use(lab.second)  # 系统代理换了（或开关切换），连接不重建
        result = pool.submit(pool.call_tool(server, "ping", {})).result(timeout=30)
    finally:
        pool.close()
    assert not result.isError
    assert len(lab.first.requests) == on_first and lab.second.requests


def test_the_mcp_client_keeps_the_sdk_defaults() -> None:
    from app.tools.mcp.client import _mcp_http_client

    client = _mcp_http_client(headers={"X": "1"})
    assert client.timeout.read == 300.0 and not client.follow_redirects
    assert client.headers["X"] == "1"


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
