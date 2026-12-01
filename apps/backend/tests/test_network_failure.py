"""对外联网失败的统一归类（``NetworkFailure``）及其各出口：网页搜索、网页抓取、MCP 注册表、MCP 服务、模型调用。

守住的事实：本机代理拒绝建立隧道时 ``ProxyError`` 的文字就是 ``503 Service Unavailable``，各出口不能再把它说成
远端服务的问题、也不能叫模型接着重试；服务确实答了（HTTP 状态码）或本机子进程超时不归这里。
"""

from __future__ import annotations

import socket

import httpcore
import httpx
import openai
import pytest

from app.core.llm_provider.model_failure import extract_model_response_message
from app.core.tool.handler.search_mcp_registry import SearchMCPRegistryTool
from app.core.tool.handler.web.firecrawl_client import WebFetchItem
from app.core.tool.handler.web.mcp_registry_client import MCPRegistryClient, RegistryServer
from app.core.tool.handler.web_fetch import WebFetchTool
from app.core.tool.handler.web_search import WebSearchTool
from app.utils import network_failure
from app.utils.network_failure import NetworkFailure, NetworkFailureKind

REQUEST = httpx.Request("POST", "https://api.firecrawl.dev/v2/search")


@pytest.fixture(autouse=True)
def system_proxy(monkeypatch: pytest.MonkeyPatch) -> None:
    """固定「系统代理」：结果不随跑测试的机器的代理设置变化。"""
    proxy = "http://user:pw@127.0.0.1:1082"
    monkeypatch.setattr(network_failure, "proxy_for", lambda _url: proxy)
    monkeypatch.setattr(network_failure, "system_proxy", lambda: proxy)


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

    def fetch(self, *_args: object) -> list[WebFetchItem]:
        raise self.exc


def test_web_search_and_fetch_report_the_network_instead_of_asking_for_a_retry() -> None:
    searched = WebSearchTool(_Failing(PROXY_ERROR)).execute("x")  # type: ignore[arg-type]
    fetched = WebFetchTool(_Failing(PROXY_ERROR)).execute(["https://example.com"])  # type: ignore[arg-type]
    for observation in (searched, fetched):
        assert observation.status == "error"
        assert "the local proxy 127.0.0.1:1082" in observation.content
        assert "Try the" not in observation.content
        assert observation.display_data["status_hint"] == "代理不通"  # type: ignore[index]


def test_fetch_raises_a_network_failure_once_instead_of_failing_every_page(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    from app.core.tool.handler.web.firecrawl_client import FirecrawlClient

    client = FirecrawlClient()
    monkeypatch.setattr(client, "_post", lambda *_: (_ for _ in ()).throw(PROXY_ERROR))
    with pytest.raises(httpx.ProxyError):
        client.fetch(["https://a.example", "https://b.example"], "markdown", 100)


def test_registry_search_reports_the_network_and_splits_several_words(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    failed = SearchMCPRegistryTool(_Failing(PROXY_ERROR)).execute("playwright")  # type: ignore[arg-type]
    assert failed.status == "error" and "MCP Registry search failed" in failed.content

    asked: list[str] = []

    def one(word: str, _limit: int) -> list[RegistryServer]:
        asked.append(word)
        names = {
            "playwright": ["ms/playwright", "a/playwright-browser"],
            "browser": ["a/playwright-browser", "b/browser"],
        }
        return [
            RegistryServer(name=name, description="", website=None, repository=None)
            for name in names[word]
        ]

    client = MCPRegistryClient()
    monkeypatch.setattr(client, "_search_one", one)
    found = client.search("Playwright  browser playwright", 5)
    assert asked == ["playwright", "browser"]
    # 两个词都命中的排在最前，其余按首次出现的顺序。
    assert [server.name for server in found] == [
        "a/playwright-browser",
        "ms/playwright",
        "b/browser",
    ]


def test_model_failure_text_names_the_proxy_when_no_response_came_back() -> None:
    request = httpx.Request("POST", "https://api.anthropic.com/v1/messages")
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
