"""后端对外请求走不走代理、走哪个：唯一的决定处，以及按这个决定为**每个请求**选路的 httpx 客户端。

规则：

- 开关是配置页「网络 · 使用系统代理」（``Settings.USE_SYSTEM_PROXY``，默认开）。开着时用操作系统代理
  （macOS scutil / Windows 注册表 / 其他平台的环境变量，经 ``urllib.request.getproxies``），https 优先；
  关着、或系统没有代理时直连。
- 目标在本机回环或命中系统的「不走代理」例外（含 ``NO_PROXY``）时直连（模型地址写 ``localhost`` 时不会被送进代理）。

为什么按请求选路、不在建客户端时定：客户端要长期复用（模型客户端跨一次驱动、MCP 长连接、网页工具是进程级单例），
建客户端时定死的路由跟不上开关与系统代理的变化；而「判断变了就关掉旧客户端重建」会打断别的线程正在用它的
请求（关闭连接池不唤醒阻塞在读上的线程，只能等满时限）。这里改成 transport 在每个请求时调 :func:`proxy_for`，
按结果从「直连 / 各代理地址」分别缓存的子连接池里取一个转发；子连接池只在客户端整体关闭时关，切换不碍在途请求。
已经建立的长流（如 MCP 的 SSE GET）在它重连前仍走原来的路。

这次请求实际走的代理记在请求的 ``extensions``（:func:`request_proxy`），报错文案读它，不在事后重算。
客户端显式给了 transport，httpx 不再从环境变量读代理（``HTTPS_PROXY`` 等不会绕过开关）。httpx 的子连接池共用
进程内一份 SSL 上下文（:func:`_ssl_context`，首次使用时按 ``SSL_CERT_FILE`` 等证书配置建一次）：httpx 每建一个
transport 就新建一份、重读一遍证书包（约 11ms），而模型客户端每次驱动都新建，这一下就落在事件循环上。
``httpx2`` 的子连接池用自己的默认上下文，构造不读证书包，不经这里。

后端全部对外 HTTP 客户端（模型、网页工具、MCP 注册表、MCP 远程服务）都经这里建；不归这里的：终端命令用用户
自己 shell 的环境，内置浏览器由 Chromium 按系统代理走。代理地址可能带凭据，不进日志。
"""

from __future__ import annotations

import functools
import ipaddress
import ssl
import threading
import urllib.request
from collections.abc import Callable
from typing import Any, Generic, TypeVar
from urllib.parse import urlsplit

import httpx
import httpx2

from app.common.config.settings import Settings

__all__ = [
    "proxied_async_client",
    "proxied_async_client2",
    "proxied_client",
    "proxy_for",
    "request_proxy",
    "system_proxy",
]

# 请求 ``extensions`` 里记「这次请求走的代理」的键；值为代理 URL，直连为 ``None``。
_ROUTE_KEY = "cosir_proxy"

T = TypeVar("T")


def system_proxy() -> str | None:
    """开关开着时的系统代理 URL（如 ``http://127.0.0.1:7897``）；开关关着或系统没有代理时为 ``None``。"""

    if not Settings.USE_SYSTEM_PROXY:
        return None
    try:
        proxies = urllib.request.getproxies()
    except Exception:  # noqa: BLE001 —— 读不到系统代理就直连，不能因此发不出请求
        return None
    proxy = proxies.get("https") or proxies.get("http")
    return proxy.strip() if isinstance(proxy, str) and proxy.strip() else None


def proxy_for(url: str) -> str | None:
    """访问 ``url`` 时该用的代理；``None`` 即直连（开关关、系统没代理、本机回环、命中不走代理的例外）。"""

    proxy = system_proxy()
    if proxy is None:
        return None
    host = urlsplit(url).hostname
    if host is None or _is_loopback(host) or urllib.request.proxy_bypass(host):
        return None
    return proxy


def request_proxy(request: httpx.Request | httpx2.Request) -> str | None:
    """这次请求实际走的代理（发出时由 transport 记下）；直连或不是经这里的客户端发出的为 ``None``。"""

    return request.extensions.get(_ROUTE_KEY)


def proxied_client(**kwargs: Any) -> httpx.Client:
    """按请求选路的同步客户端；其余参数原样交给 ``httpx.Client``（不要再传 ``proxy`` / ``mounts`` / ``transport``）。"""

    return httpx.Client(transport=_ProxyRoutingTransport(), **kwargs)


def proxied_async_client(**kwargs: Any) -> httpx.AsyncClient:
    """同 :func:`proxied_client` 的异步版本。"""

    return httpx.AsyncClient(transport=_AsyncProxyRoutingTransport(), **kwargs)


def proxied_async_client2(**kwargs: Any) -> httpx2.AsyncClient:
    """同 :func:`proxied_async_client`，给只收 ``httpx2`` 客户端的 Anthropic SDK 用。"""

    return httpx2.AsyncClient(transport=_AsyncProxyRoutingTransport2(), **kwargs)


class _Routes(Generic[T]):
    """按代理地址缓存的子 transport（``None`` 为直连）；跨线程共用，取与建在一把锁里，只在整体关闭时关。"""

    def __init__(self, build: Callable[[str | None], T]) -> None:
        self._build = build
        self._lock = threading.Lock()
        self._by_proxy: dict[str | None, T] = {}

    def pick(self, request: httpx.Request | httpx2.Request) -> T:
        proxy = proxy_for(str(request.url))
        request.extensions[_ROUTE_KEY] = proxy
        with self._lock:
            transport = self._by_proxy.get(proxy)
            if transport is None:
                transport = self._by_proxy[proxy] = self._build(proxy)
            return transport

    def take_all(self) -> list[T]:
        with self._lock:
            transports = list(self._by_proxy.values())
            self._by_proxy.clear()
        return transports


class _ProxyRoutingTransport(httpx.BaseTransport):
    def __init__(self) -> None:
        self._routes = _Routes(
            lambda proxy: httpx.HTTPTransport(proxy=proxy, verify=_ssl_context())
        )

    def handle_request(self, request: httpx.Request) -> httpx.Response:
        return self._routes.pick(request).handle_request(request)

    def close(self) -> None:
        for transport in self._routes.take_all():
            transport.close()


class _AsyncProxyRoutingTransport(httpx.AsyncBaseTransport):
    def __init__(self) -> None:
        self._routes = _Routes(
            lambda proxy: httpx.AsyncHTTPTransport(proxy=proxy, verify=_ssl_context())
        )

    async def handle_async_request(self, request: httpx.Request) -> httpx.Response:
        return await self._routes.pick(request).handle_async_request(request)

    async def aclose(self) -> None:
        for transport in self._routes.take_all():
            await transport.aclose()


class _AsyncProxyRoutingTransport2(httpx2.AsyncBaseTransport):
    def __init__(self) -> None:
        self._routes = _Routes(lambda proxy: httpx2.AsyncHTTPTransport(proxy=proxy))

    async def handle_async_request(self, request: httpx2.Request) -> httpx2.Response:
        return await self._routes.pick(request).handle_async_request(request)

    async def aclose(self) -> None:
        for transport in self._routes.take_all():
            await transport.aclose()


@functools.cache
def _ssl_context() -> ssl.SSLContext:
    """httpx 子连接池共用的证书校验上下文；与 httpx 默认的构造相同（含 ``SSL_CERT_FILE`` / ``SSL_CERT_DIR``）。"""
    return httpx.create_ssl_context()


def _is_loopback(host: str) -> bool:
    if host == "localhost" or host.endswith(".localhost"):
        return True
    try:
        return ipaddress.ip_address(host.strip("[]")).is_loopback
    except ValueError:
        return False
