"""对外联网失败的统一归类：代理不通、域名解析失败、连不上、TLS 失败、超时。

为什么要一处归类：这些失败发生在本机网络与代理这一层，与要访问的是哪个服务无关；可是 httpx 的报错文字常常
像远端的回应——代理拒绝建立隧道时 ``ProxyError`` 的文字就是代理回的 ``503 Service Unavailable``，与远端服务
返回 503 一模一样。各调用方各自 ``str(exc)`` 时，就会把本机代理的问题说成「Firecrawl 出错」「服务没在运行」，
还叫模型重试；而网络断着的时候，所有联网工具都会以同样的方式失败，连着重试只会让每次都白等到超时。

所以只认异常类型（含 SDK 包装后的异常链与异常组），在一处给出三种说法：卡片短提示、给用户的一句话、给
模型的一句话（说清别再连着试、请用户检查网络或代理）。调用方（网页工具、MCP 注册表、MCP 远程服务、模型
调用）拿到非 ``None`` 时用它，拿到 ``None`` 时照旧走各自的规则——服务确实答了（HTTP 状态码）不归这里管。

代理地址只给出主机与端口，不带可能存在的凭据（同 ``http_proxy`` 的约束）。
"""

from __future__ import annotations

import socket
import ssl
from collections.abc import Iterator
from dataclasses import dataclass
from enum import StrEnum
from urllib.parse import urlsplit

import httpcore
import httpx
import httpx2

from app.common.http_proxy import request_proxy


class NetworkFailureKind(StrEnum):
    PROXY = "proxy"
    DNS = "dns"
    CONNECT = "connect"
    TLS = "tls"
    TIMEOUT = "timeout"


_STATUS_HINTS: dict[NetworkFailureKind, str] = {
    NetworkFailureKind.PROXY: "代理不通",
    NetworkFailureKind.DNS: "域名解析失败",
    NetworkFailureKind.CONNECT: "网络不通",
    NetworkFailureKind.TLS: "安全连接失败",
    NetworkFailureKind.TIMEOUT: "连接超时",
}

_PROXY_ERRORS = (httpx.ProxyError, httpx2.ProxyError, httpcore.ProxyError)
_TIMEOUT_ERRORS = (httpx.TimeoutException, httpx2.TimeoutException, httpcore.TimeoutException)
_TRANSPORT_ERRORS = (httpx.TransportError, httpx2.TransportError, httpcore.NetworkError)


@dataclass(frozen=True)
class NetworkFailure:
    """``proxy`` 是这次请求经过的本机代理（主机:端口），直连为 ``None``；``target`` 是要访问的主机，
    取不到为 ``None``。"""

    kind: NetworkFailureKind
    proxy: str | None
    target: str | None

    @classmethod
    def from_exception(cls, exc: BaseException) -> NetworkFailure | None:
        """认出联网失败；服务答了（含 HTTP 错误状态）或与网络无关时返回 ``None``。

        超时只认 HTTP 库的超时：裸 ``TimeoutError`` 也可能来自本机子进程（stdio MCP 启动慢），不是网络问题。
        """

        errors = list(cls._chain(exc))
        kind = cls._kind(errors)
        if kind is None:
            return None
        request = cls._request(errors)
        if request is None:
            return cls(kind=kind, proxy=None, target=None)
        return cls(
            kind=kind,
            proxy=cls._proxy_address(request_proxy(request)),
            target=request.url.host or None,
        )

    def status_hint(self) -> str:
        return _STATUS_HINTS[self.kind]

    def for_user(self) -> str:
        """给用户看的一句话：说清是本机这一侧哪里不通、该去检查什么。"""

        # 主机名与中文之间留空格（全角标点前不留），没有主机名时说「服务」。
        name, gap = (self.target, " ") if self.target else ("服务", "")
        via = f"（经本机代理 {self.proxy}）" if self.proxy else ""
        match self.kind:
            case NetworkFailureKind.PROXY:
                proxy = f"本机代理 {self.proxy} " if self.proxy else "本机代理"
                return f"{proxy}连不到{gap}{name}，请检查代理软件是否正常"
            case NetworkFailureKind.DNS:
                return f"解析不了{gap}{name}{gap}的域名{via}，请检查网络或 DNS 设置"
            case NetworkFailureKind.CONNECT:
                return f"连不上{gap}{name}{via}，请检查网络" + ("或代理" if self.proxy else "")
            case NetworkFailureKind.TLS:
                return f"与{gap}{name}{gap}建立安全连接失败{via}，常见于代理或证书拦截"
            case NetworkFailureKind.TIMEOUT:
                return f"连接{gap}{name}{gap}超时{via}，网络可能不稳定"

    def for_model(self, what: str) -> str:
        """给模型的一句话；``what`` 是失败的动作（如 ``web search``）。

        说清这是用户电脑的网络问题、其他联网工具同样会失败：连着换工具重试只会每次都等到超时。超时可能是一时的，
        允许再试一次；其余要用户先处理。
        """

        target = f" to {self.target}" if self.target else ""
        via = f" through the local proxy {self.proxy}" if self.proxy else ""
        proxy = f"the local proxy {self.proxy}" if self.proxy else "the local proxy"
        cause = {
            NetworkFailureKind.PROXY: f"{proxy} could not connect{target}",
            NetworkFailureKind.DNS: f"the domain name{target.replace(' to', ' of')} could not be resolved{via}",
            NetworkFailureKind.CONNECT: f"the connection{target} could not be made{via}",
            NetworkFailureKind.TLS: f"the secure (TLS) connection{target} failed{via}",
            NetworkFailureKind.TIMEOUT: f"the connection{target} timed out{via}",
        }[self.kind]
        if self.kind is NetworkFailureKind.TIMEOUT:
            advice = "It may be temporary: retry at most once."
        else:
            advice = (
                "This is the user's network, not the remote service: other internet tools will fail the same way, "
                "so stop retrying and ask the user to check their network or proxy."
            )
        return f"{what} failed: {cause}. {advice}"

    @staticmethod
    def _chain(exc: BaseException) -> Iterator[BaseException]:
        """异常本身、它的 cause / context 链，以及异常组里的每个叶子（MCP 客户端在任务组里抛），去重防环。"""

        pending: list[BaseException] = [exc]
        seen: set[int] = set()
        while pending:
            current = pending.pop(0)
            if id(current) in seen:
                continue
            seen.add(id(current))
            yield current
            if isinstance(current, BaseExceptionGroup):
                pending.extend(current.exceptions)
            for linked in (current.__cause__, current.__context__):
                if linked is not None:
                    pending.append(linked)

    @staticmethod
    def _kind(errors: list[BaseException]) -> NetworkFailureKind | None:
        if any(isinstance(error, _PROXY_ERRORS) for error in errors):
            return NetworkFailureKind.PROXY
        if not any(isinstance(error, _TRANSPORT_ERRORS) for error in errors):
            return None
        if any(isinstance(error, (*_TIMEOUT_ERRORS, socket.timeout)) for error in errors):
            return NetworkFailureKind.TIMEOUT
        if any(isinstance(error, socket.gaierror) for error in errors):
            return NetworkFailureKind.DNS
        if any(isinstance(error, ssl.SSLError) for error in errors):
            return NetworkFailureKind.TLS
        if any(
            isinstance(error, httpx.ConnectError | httpx2.ConnectError | httpcore.ConnectError)
            for error in errors
        ):
            # 域名解析失败在部分平台只体现在文字里（getaddrinfo 的报错被包成 ConnectError）。
            text = " ".join(str(error) for error in errors).lower()
            if (
                "nodename nor servname" in text
                or "name or service not known" in text
                or "getaddrinfo" in text
            ):
                return NetworkFailureKind.DNS
            return NetworkFailureKind.CONNECT
        # 读写到一半断开（对端或代理提前关闭）：同属连不通。
        return NetworkFailureKind.CONNECT

    @staticmethod
    def _request(errors: list[BaseException]) -> httpx.Request | httpx2.Request | None:
        """失败的那个请求：目标主机与它实际走的代理都从它读（代理由选路 transport 在发出时记下，不事后重算）。"""
        for error in errors:
            if isinstance(error, httpx.RequestError | httpx2.RequestError):
                try:
                    return error.request
                except RuntimeError:  # 异常没绑定请求（直接构造的）时 httpx 抛 RuntimeError
                    continue
        return None

    @staticmethod
    def _proxy_address(proxy: str | None) -> str | None:
        """代理 URL 只留主机与端口（可能带凭据）。"""
        if proxy is None:
            return None
        parts = urlsplit(proxy if "://" in proxy else f"http://{proxy}")
        if parts.hostname is None:
            return None
        return f"{parts.hostname}:{parts.port}" if parts.port else parts.hostname
