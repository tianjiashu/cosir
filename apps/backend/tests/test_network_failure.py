"""对外联网失败的统一归类（``NetworkFailure``）及其各出口：网页搜索、网页抓取、MCP 注册表、MCP 服务、模型调用。

守住的事实：本机代理拒绝建立隧道时 ``ProxyError`` 的文字就是 ``503 Service Unavailable``，各出口不能再把它说成
远端服务的问题、也不能叫模型接着重试；服务确实答了（HTTP 状态码）或本机子进程超时不归这里。
"""

from __future__ import annotations

import socket
import urllib.request
from collections.abc import Callable
from pathlib import Path

import httpcore
import httpx
import openai
import pytest

from app.core.llm_provider.model_failure import extract_model_response_message
from app.core.tool.handler.search_mcp_registry import SearchMCPRegistryTool
from app.core.tool.handler.web.firecrawl_client import FirecrawlClient
from app.core.tool.handler.web_fetch import WebFetchTool
from app.core.tool.handler.web_search import WebSearchTool
from app.core.tool.schemas import ToolExecutionContext
from app.common import http_proxy
from app.common.network_failure import NetworkFailure, NetworkFailureKind

PROXY = "http://user:pw@127.0.0.1:1082"


def _routed(url: str) -> httpx.Request:
    """经代理发出的请求：选路 transport 发出时会把走的代理记在请求上（见 ``http_proxy.request_proxy``）。"""
    request = httpx.Request("POST", url)
    request.extensions[http_proxy._ROUTE_KEY] = PROXY
    return request


REQUEST = _routed("https://api.firecrawl.dev/v2/search")


def _raised(inner: BaseException, outer: type[httpx.RequestError]) -> BaseException:
    try:
        try:
            raise inner
        except BaseException as exc:
            raise outer(str(inner), request=REQUEST) from exc
    except BaseException as exc:
        return exc


PROXY_ERROR = _raised(httpcore.ProxyError("503 Service Unavailable"), httpx.ProxyError)


@pytest.mark.parametrize(
    ("exc", "kind"),
    [
        (PROXY_ERROR, NetworkFailureKind.PROXY),
        (
            _raised(socket.gaierror(8, "nodename nor servname provided"), httpx.ConnectError),
            NetworkFailureKind.DNS,
        ),
        (
            _raised(ConnectionRefusedError(61, "refused"), httpx.ConnectError),
            NetworkFailureKind.CONNECT,
        ),
        (_raised(httpcore.ReadTimeout("timed out"), httpx.ReadTimeout), NetworkFailureKind.TIMEOUT),
    ],
)
def test_network_failures_are_told_apart_by_exception_type(
    exc: BaseException, kind: NetworkFailureKind
) -> None:
    failure = NetworkFailure.from_exception(exc)
    assert failure is not None and failure.kind is kind
    assert failure.target == "api.firecrawl.dev"
    # 代理地址只给主机与端口，凭据不外露。
    assert failure.proxy == "127.0.0.1:1082"
    assert "pw" not in failure.for_user() and "pw" not in failure.for_model("Web search")


def test_the_service_answering_or_a_local_process_timing_out_is_not_a_network_failure() -> None:
    answered = httpx.HTTPStatusError(
        "x", request=REQUEST, response=httpx.Response(503, request=REQUEST)
    )
    assert NetworkFailure.from_exception(answered) is None
    assert NetworkFailure.from_exception(TimeoutError()) is None


def test_a_proxy_failure_is_blamed_on_the_proxy_not_the_remote_service() -> None:
    failure = NetworkFailure.from_exception(PROXY_ERROR)
    assert failure is not None
    assert failure.status_hint() == "代理不通"
    assert (
        failure.for_user()
        == "本机代理 127.0.0.1:1082 连不到 api.firecrawl.dev，请检查代理软件是否正常"
    )
    told = failure.for_model("Web search")
    assert "not the remote service" in told and "stop retrying" in told


class _Failing:
    def __init__(self, exc: BaseException) -> None:
        self.exc = exc

    def search(self, *_args: object) -> list[object]:
        raise self.exc


def _client_posting(answer: Callable[[str], object]) -> FirecrawlClient:
    """真实的 ``FirecrawlClient``，只把一次请求换成 ``answer(url)``：返回值即响应，抛出即失败。"""
    client = FirecrawlClient()

    def post(_endpoint: str, body: dict[str, object]) -> object:
        result = answer(str(body["url"]))
        if isinstance(result, BaseException):
            raise result
        return result

    client._post = post  # type: ignore[method-assign]
    return client


def test_web_search_and_fetch_report_the_network_instead_of_asking_for_a_retry() -> None:
    searched = WebSearchTool(_Failing(PROXY_ERROR)).execute("x")  # type: ignore[arg-type]
    # 每一页都败在本机代理：整体说成网络问题，不逐页列「抓取失败」、不建议换来源。
    fetched = WebFetchTool(_client_posting(lambda _url: PROXY_ERROR)).execute(
        ["https://a.example", "https://b.example"]
    )
    for observation in (searched, fetched):
        assert observation.status == "error"
        assert "the local proxy 127.0.0.1:1082" in observation.content
        assert "Try the" not in observation.content
        assert "choose other sources" not in observation.content
        assert observation.display_data["status_hint"] == "代理不通"  # type: ignore[index]


def test_one_slow_page_fails_alone_instead_of_the_whole_fetch() -> None:
    """读超时是 Firecrawl 抓这一页慢，不是本机断网：其余页面照常返回，这一页用统一的超时说法。"""
    timeout = httpx.ReadTimeout("timed out", request=_routed("https://api.firecrawl.dev/v2/scrape"))
    ok = {"success": True, "data": {"markdown": "hello", "metadata": {"title": "ok"}}}
    client = _client_posting(lambda url: timeout if "slow" in url else ok)

    items = client.fetch(["https://good.example", "https://slow.example"], "markdown", 100)
    assert items[0].error == "" and items[0].network is None
    assert items[1].network is not None and items[1].network.kind is NetworkFailureKind.TIMEOUT

    observation = WebFetchTool(client).execute(["https://good.example", "https://slow.example"])
    assert observation.status == "success"
    assert observation.content.startswith("partial: 1 of 2 pages failed")
    failed_line = "failed: https://slow.example: Fetching this page failed: the connection to api.firecrawl.dev"
    assert f"{failed_line} timed out" in observation.content
    assert "hello" in observation.content


def test_registry_search_reports_the_network() -> None:
    failed = SearchMCPRegistryTool(_Failing(PROXY_ERROR)).execute(  # type: ignore[arg-type]
        "playwright",
        8,
        ToolExecutionContext(
            step_id="s", session_id=1, workspace_id=1, workspace_root=Path("/w"), run_id=1
        ),
    )
    assert failed.status == "error" and "MCP Registry search failed" in failed.content
    assert failed.display_data["status_hint"] == "代理不通"  # type: ignore[index]


def test_model_failure_text_names_the_proxy_when_no_response_came_back() -> None:
    request = _routed("https://api.anthropic.com/v1/messages")
    try:
        try:
            raise httpx.ProxyError("503 Service Unavailable", request=request)
        except httpx.ProxyError as exc:
            raise openai.APIConnectionError(request=request) from exc
    except openai.APIConnectionError as exc:
        wrapped = exc
    assert extract_model_response_message(wrapped) == (
        "本机代理 127.0.0.1:1082 连不到 api.anthropic.com，请检查代理软件是否正常"
    )


def test_an_mcp_server_behind_a_broken_proxy_is_not_reported_as_down() -> None:
    from app.tools.mcp.failure import MCPFailure, MCPFailureKind
    from tests.test_mcp_failure import _REMOTE

    failure = MCPFailure.from_exception(BaseExceptionGroup("connect", [PROXY_ERROR]), _REMOTE)
    assert failure.kind is MCPFailureKind.UNREACHABLE
    assert failure.status_hint() == "代理不通"
    assert failure.for_user().startswith("本机代理 127.0.0.1:1082")
    assert "Check whether the server is running" not in failure.for_model()
    # 一时连不上不撤销测试记录：网络好了服务照旧可用。
    assert not failure.invalidates_test


def test_the_proxy_named_is_the_one_the_request_took_not_the_current_switch(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """真实请求经一个连不上的代理失败；之后开关关掉，同一个失败仍说经过了那个代理（不事后重算）。"""
    from app.common.config.settings import Settings
    from app.common.http_proxy import proxied_client
    from tests.proxy_lab import free_port

    dead = f"http://127.0.0.1:{free_port()}"
    monkeypatch.setattr(Settings, "USE_SYSTEM_PROXY", True)
    monkeypatch.setattr(urllib.request, "getproxies", lambda: {"http": dead, "https": dead})
    monkeypatch.setattr(urllib.request, "proxy_bypass", lambda host: False)
    with pytest.raises(httpx.HTTPError) as raised:
        proxied_client(timeout=3).get("http://api.repro.test:9/x")
    monkeypatch.setattr(Settings, "USE_SYSTEM_PROXY", False)
    failure = NetworkFailure.from_exception(raised.value)
    assert failure is not None and failure.proxy == dead.removeprefix("http://")
    assert failure.target == "api.repro.test"
