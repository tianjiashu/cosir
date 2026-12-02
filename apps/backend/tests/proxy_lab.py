"""本机代理实验台：会逐条记账的 HTTP 转发代理与在后台线程里跑的 ASGI 服务，供代理与网络失败的用例用。

目标主机用 ``*.repro.test``：只有经代理才「到得了」（代理按 Host 头的端口转给 127.0.0.1），从记账就能看出请求
走没走代理、走的是哪一个。
"""

from __future__ import annotations

import socket
import threading
import time
from urllib.parse import urlsplit

import httpx
import uvicorn


def free_port() -> int:
    with socket.socket() as s:
        s.bind(("127.0.0.1", 0))
        return s.getsockname()[1]


def serve(app, port: int) -> uvicorn.Server:  # type: ignore[no-untyped-def]
    """在后台线程起一个 ASGI 服务，等它开始监听再返回；用完设 ``should_exit``。"""
    server = uvicorn.Server(uvicorn.Config(app, host="127.0.0.1", port=port, log_level="error"))
    threading.Thread(target=server.run, daemon=True).start()
    while not server.started:
        time.sleep(0.02)
    return server


class ForwardProxy:
    """HTTP 转发代理：收绝对形式的请求，转给 127.0.0.1 上 Host 头里的端口，记下每一条（方法、主机、路径）。"""

    def __init__(self) -> None:
        self.requests: list[str] = []

    async def __call__(self, scope, receive, send):  # type: ignore[no-untyped-def]
        if scope["type"] != "http":
            return
        host = dict(scope["headers"])[b"host"].decode()
        url = urlsplit(f"http://{host}{scope['path']}")
        self.requests.append(f"{scope['method']} {host}{scope['path']}")
        body = b""
        while True:
            message = await receive()
            body += message.get("body", b"")
            if not message.get("more_body"):
                break
        headers = [
            (k, v) for k, v in scope["headers"] if k.lower() not in {b"host", b"proxy-connection"}
        ]
        query = f"?{url.query}" if url.query else ""
        upstream = f"http://127.0.0.1:{url.port}{url.path}{query}"
        async with (
            httpx.AsyncClient(trust_env=False, timeout=30) as client,
            client.stream(scope["method"], upstream, headers=headers, content=body) as r,
        ):
            await send(
                {
                    "type": "http.response.start",
                    "status": r.status_code,
                    "headers": [
                        (k.encode(), v.encode())
                        for k, v in r.headers.items()
                        if k.lower() not in {"transfer-encoding", "connection"}
                    ],
                }
            )
            async for chunk in r.aiter_raw():
                await send({"type": "http.response.body", "body": chunk, "more_body": True})
            await send({"type": "http.response.body", "body": b""})


class ProxyLab:
    """两个记账代理（``first`` / ``second``）与系统代理的打桩：``use(proxy)`` 把系统代理指向其中一个。"""

    def __init__(self, monkeypatch) -> None:  # type: ignore[no-untyped-def]
        import urllib.request

        self._monkeypatch = monkeypatch
        self._urllib = urllib.request
        self.first, self.second = ForwardProxy(), ForwardProxy()
        self._addresses: dict[int, str] = {}
        self.servers: list[uvicorn.Server] = []
        for proxy in (self.first, self.second):
            port = free_port()
            self.servers.append(serve(proxy, port))
            self._addresses[id(proxy)] = f"http://127.0.0.1:{port}"
        monkeypatch.setattr(urllib.request, "proxy_bypass", lambda host: False)

    def use(self, proxy: ForwardProxy) -> None:
        address = self._addresses[id(proxy)]
        self._monkeypatch.setattr(
            self._urllib, "getproxies", lambda: {"http": address, "https": address}
        )

    def serve(self, app) -> int:  # type: ignore[no-untyped-def]
        port = free_port()
        self.servers.append(serve(app, port))
        return port

    def close(self) -> None:
        for server in self.servers:
            server.should_exit = True
