"""search_mcp_registry：查得到厂商自己的服务、安装方式翻译成能照抄的配置草稿、注册表答得不对时就地收住。

测试数据是 2026-12-02 对真实注册表（``version=latest&limit=100``）的响应，``github`` 一页截到前 12 条并保留
下一页游标；HTTP 层换成 MockTransport，其余走真实代码。
"""

from __future__ import annotations

import json
from pathlib import Path
from typing import Any

import httpx
import pytest

from app.core.tool.handler.mcp_registry.install_draft import InstallDraft
from app.core.tool.handler.mcp_registry.registry_client import MCPRegistryClient, RegistryServer
from app.core.tool.handler.search_mcp_registry import SearchMCPRegistryTool
from app.core.tool.schemas import ToolExecutionContext
from app.service.configuration.extension_scope import ExtensionScope
from app.service.configuration.mcp.configuration import (
    MCPConfiguration,
    MCPServerConfig,
    ScopedMCPServer,
)
from app.service.configuration.mcp.machine_state import MCPMachineState, MCPServerCatalog
from app.tools.tool_models.configuration_args import MCPServerChange

SEARCHES: dict[str, Any] = json.loads(
    (Path(__file__).parent / "fixtures" / "mcp_registry" / "searches_2026-12-02.json").read_text(
        encoding="utf-8"
    )
)


def _client(
    answer: dict[str, Any] | None = None, asked: list[str] | None = None
) -> MCPRegistryClient:
    """真实客户端，按 ``search`` 参数从 ``answer``（缺省为实查数据）取响应；``asked`` 记下查过的词。"""

    searches = SEARCHES if answer is None else answer

    def handler(request: httpx.Request) -> httpx.Response:
        term = request.url.params["search"]
        assert request.url.params["version"] == "latest"
        if asked is not None:
            asked.append(term)
        return httpx.Response(
            200, json=searches.get(term, {"servers": [], "metadata": {"count": 0}})
        )

    client = MCPRegistryClient()
    client._http = httpx.Client(transport=httpx.MockTransport(handler))
    return client


def _server(name: str) -> RegistryServer:
    for result in SEARCHES.values():
        for entry in result["servers"]:
            if entry["server"]["name"] == name:
                return RegistryServer.from_entry(entry["server"])
    raise KeyError(name)


def _install(name: str, kind: str) -> InstallDraft:
    return next(install for install in _server(name).installs if install.kind == kind)


def _context(root: Path) -> ToolExecutionContext:
    return ToolExecutionContext(
        step_id="s", session_id=1, workspace_id=1, workspace_root=root, run_id=1
    )


def _valid(config: dict[str, object]) -> MCPServerChange:
    """草稿要能原样交给 propose_configuration（只补 scope）。"""
    return MCPServerChange.model_validate({"type": "mcp_server", "scope": "system", **config})


# ── 查询与排序 ──────────────────────────────────────────────────────────────


@pytest.mark.parametrize(
    ("query", "official"),
    [
        ("github", "io.github.github/github-mcp-server"),
        ("notion", "com.notion/mcp"),
        ("linear", "app.linear/linear"),
        ("figma", "com.figma.mcp/mcp"),
        ("GitHub", "io.github.github/github-mcp-server"),
    ],
)
def test_the_vendors_own_server_comes_first(query: str, official: str) -> None:
    assert _client().search(query, 8)[0].name == official


def test_playwright_by_microsoft_is_among_the_first_candidates() -> None:
    """发布者认不出厂商时靠核心名：playwright-mcp 与同名的几条排在最前，由模型按发布者挑。"""
    names = [server.name for server in _client().search("playwright", 8)]
    assert "io.github.microsoft/playwright-mcp" in names[:3]


def test_a_truncated_page_asks_again_for_the_publisher() -> None:
    """github 命中几千条 io.github.*：一页取不全时补查 ``github/``；一页就齐了的不补。"""
    asked: list[str] = []
    _client(asked=asked).search("github", 8)
    assert asked == ["github", "github/"]
    asked.clear()
    _client(asked=asked).search("notion", 8)
    assert asked == ["notion"]


def test_servers_that_only_match_through_the_namespace_prefix_are_dropped() -> None:
    names = {server.name for server in _client().search("github", 20)}
    # io.github.HOTAgithub/hailab-japan-company-data 只是发布者名里碰巧含 github。
    assert "io.github.HOTAgithub/hailab-japan-company-data" not in names
    assert all(not name.startswith("io.github.NotUsingGithub/") for name in names)


def test_several_words_are_searched_one_by_one_and_both_hits_rank_first() -> None:
    def entry(name: str) -> dict[str, Any]:
        return {"server": {"name": name, "description": ""}}

    answer = {
        "playwright": {"servers": [entry("a/playwright"), entry("b/playwright-browser")]},
        "browser": {"servers": [entry("b/playwright-browser"), entry("c/browser")]},
    }
    asked: list[str] = []
    found = _client(answer, asked).search("Playwright  browser playwright", 5)
    assert asked == ["playwright", "browser"]
    assert [server.name for server in found] == [
        "b/playwright-browser",
        "a/playwright",
        "c/browser",
    ]


# ── 注册表答得不对 ──────────────────────────────────────────────────────────


@pytest.mark.parametrize(
    "response",
    [
        httpx.Response(200, text="<html>captive portal</html>"),
        httpx.Response(200, json={"error": "maintenance"}),
        httpx.Response(200, json=["not", "an", "object"]),
    ],
)
def test_a_response_that_is_not_the_registry_api_is_a_clear_tool_error(
    response: httpx.Response,
) -> None:
    client = MCPRegistryClient()
    client._http = httpx.Client(transport=httpx.MockTransport(lambda _request: response))
    result = SearchMCPRegistryTool(client).execute("github", 8, _context(Path("/w")))
    assert result.status == "error"
    assert "proxy or gateway page" in result.content
    assert result.display_data["status_hint"] == "注册表出错"  # type: ignore[index]


def test_a_broken_entry_is_skipped_and_the_rest_are_returned() -> None:
    good = {
        "server": {
            "name": "com.notion/mcp",
            "remotes": [{"type": "streamable-http", "url": "https://mcp.notion.com/mcp"}],
        }
    }
    answer = {
        "notion": {
            "servers": [
                {"server": {"name": "a/notion"}, "_meta": None},  # _meta 为 null 也照常解析
                {"server": {"description": "no name"}},
                {
                    "server": {"name": "b/notion", "packages": [{"identifier": "x"}]}
                },  # 缺 registryType
                "not an object",
                {
                    "server": {"name": "c/notion"},
                    "_meta": {"io.modelcontextprotocol.registry/official": {"status": "deleted"}},
                },
                good,
            ]
        }
    }
    names = [server.name for server in _client(answer).search("notion", 8)]
    assert names == ["com.notion/mcp", "a/notion"]


# ── 安装草稿 ────────────────────────────────────────────────────────────────


def test_github_official_remote_leaves_authorization_out_for_oauth() -> None:
    remote = _install("io.github.github/github-mcp-server", "remote")
    assert remote.config == {
        "name": "github",
        "transport": "streamable_http",
        "command": None,
        "args": [],
        "env": [],
        "url": "https://api.githubcopilot.com/mcp/",
        "headers": [],
    }
    (token,) = remote.inputs
    assert token.secret and not token.required
    assert token.add == {"headers": [{"key": "Authorization", "value": "${GITHUB_AUTHORIZATION}"}]}
    assert remote.note is not None and "OAuth" in remote.note
    _valid(remote.config)


def test_github_official_docker_image_keeps_its_tag_and_runtime_arguments() -> None:
    image = _install("io.github.github/github-mcp-server", "oci")
    assert image.config is not None
    assert image.config["command"] == "docker"
    assert image.config["args"] == [
        "run",
        "-i",
        "--rm",
        "-p",
        "127.0.0.1:8085:8085",
        "-e",
        "GITHUB_OAUTH_CALLBACK_PORT=8085",
        "ghcr.io/github/github-mcp-server:2.3.0",
    ]
    # 令牌在可选的启动参数里：不进草稿（不填时走 OAuth），写明加在镜像名之前的哪两个参数。
    (token,) = image.inputs
    assert token.variable == "GITHUB_TOKEN" and token.secret and not token.required
    assert token.add == {
        "args": ["-e", "GITHUB_PERSONAL_ACCESS_TOKEN=${GITHUB_TOKEN}"],
        "before": "ghcr.io/github/github-mcp-server:2.3.0",
    }
    _valid(image.config)


def test_npm_package_with_a_required_secret() -> None:
    package = _install("io.github.GLips/Figma-Context-MCP", "npm")
    assert package.config is not None
    assert package.config["command"] == "npx"
    assert package.config["args"] == ["-y", "figma-developer-mcp@0.13.2", "--stdio"]
    assert package.config["env"] == [{"key": "FIGMA_API_KEY", "value": "${FIGMA_API_KEY}"}]
    (key,) = package.inputs
    assert key.variable == "FIGMA_API_KEY" and key.secret and key.required and key.add is None
    _valid(package.config)


def test_npx_yes_is_not_repeated_and_optional_env_stays_out() -> None:
    package = _install("com.pulsemcp/playwright-stealth", "npm")
    assert package.config is not None
    assert package.config["args"] == ["-y", "playwright-stealth-mcp-server@0.2.3"]
    assert package.config["env"] == []
    assert all(not item.required and item.add is not None for item in package.inputs)


def test_pypi_package_runs_with_uvx_and_lists_optional_settings() -> None:
    package = _install("io.github.waiky-github/CrawlEyes", "pypi")
    assert package.config is not None
    assert (package.config["command"], package.config["args"]) == ("uvx", ["crawleyes==0.2.0"])
    tavily = next(item for item in package.inputs if item.variable == "TAVILY_API_KEY")
    assert tavily.secret and not tavily.required
    assert tavily.add == {"env": [{"key": "TAVILY_API_KEY", "value": "${TAVILY_API_KEY}"}]}
    assert package.note is not None and "uvx --from crawleyes==0.2.0" in package.note
    _valid(package.config)


def test_remote_url_variables_become_required_references() -> None:
    remote = _install("com.microsoft/playwright-cloud-browsers", "remote")
    assert remote.config is not None
    assert remote.config["url"] == (
        "https://${PLAYWRIGHT_CLOUD_BROWSERS_REGION}.mcp.playwright.microsoft.com/playwrightworkspaces/"
        "${PLAYWRIGHT_CLOUD_BROWSERS_WORKSPACE_ID}/mcp"
    )
    region = next(item for item in remote.inputs if item.variable.endswith("_REGION"))
    assert region.required and region.example == "eastus"
    _valid(remote.config)


def test_a_required_header_template_is_filled_in() -> None:
    remote = _install("ai.smithery/smithery-ai-github", "remote")
    assert remote.config is not None
    (header,) = remote.config["headers"]  # type: ignore[misc]
    assert header["key"] == "Authorization" and header["value"].startswith("Bearer ${")
    (key,) = remote.inputs
    assert key.secret and key.required and header["value"] == f"Bearer ${{{key.variable}}}"
    _valid(remote.config)


@pytest.mark.parametrize(
    ("name", "kind", "says"),
    [
        ("io.github.magurelabs/linear", "oci", "local streamable-http server"),
        ("io.github.adelaidasofia/linear-mcp", "mcpb", "prebuilt bundle"),
    ],
)
def test_packages_cosir_cannot_start_say_what_to_do(name: str, kind: str, says: str) -> None:
    package = _install(name, kind)
    assert package.config is None
    assert package.note is not None and says in package.note


def test_tool_result_names_the_publisher_inside_the_external_block() -> None:
    result = SearchMCPRegistryTool(_client()).execute("notion", 2, _context(Path("/w")))
    assert result.status == "success"
    assert '<registry_results source="the MCP Registry" untrusted>' in result.content
    assert '"publisher": "domain notion.com"' in result.content
    assert '"name": "com.notion/mcp"' in result.content


# ── 对照本机已有的配置 ──────────────────────────────────────────────────────


def _remote(
    name: str, url: str, *, enabled: bool = True, transport: str = "streamable_http"
) -> MCPServerConfig:
    return MCPServerConfig(name=name, transport=transport, url=url, enabled=enabled)  # type: ignore[arg-type]


def _stdio(name: str, command: str, *args: str, enabled: bool = True) -> MCPServerConfig:
    return MCPServerConfig(name=name, command=command, args=list(args), enabled=enabled)


@pytest.mark.parametrize(
    ("config", "identifier", "serves"),
    [
        # npm：版本、运行器、作用域包都不影响
        (_stdio("p", "npx", "-y", "@playwright/mcp@latest"), "@playwright/mcp", True),
        (_stdio("p", "bunx", "@playwright/mcp"), "@playwright/mcp", True),
        (_stdio("p", "npx", "-y", "@playwright/mcp-extra@1.0.0"), "@playwright/mcp", False),
        (
            _stdio("f", "npx", "-y", "FIGMA-developer-mcp@0.1.0", "--stdio"),
            "figma-developer-mcp",
            True,
        ),
        # pypi：== 版本、uvx --from
        (_stdio("c", "uvx", "--from", "crawleyes==0.1.0", "crawleyes-mcp"), "crawleyes", True),
        (_stdio("c", "uvx", "crawleyes"), "crawleyes-pro", False),
        # 镜像：注册表的 identifier 带标签、用户写的可以带别的标签、省掉 docker.io/、或用摘要
        (
            _stdio(
                "g",
                "docker",
                "run",
                "-i",
                "--rm",
                "-e",
                "T=x",
                "ghcr.io/github/github-mcp-server:1.0.0",
            ),
            "ghcr.io/github/github-mcp-server:2.3.0",
            True,
        ),
        (
            _stdio("m", "docker", "run", "-i", "mcp/filesystem"),
            "docker.io/mcp/filesystem:1.0.2",
            True,
        ),
        (
            _stdio("m", "docker", "run", "-i", "mcp/filesystem@sha256:abc"),
            "docker.io/mcp/filesystem:1.0.2",
            True,
        ),
        # 端口映射这类带冒号的值不会被当成镜像
        (_stdio("g", "docker", "run", "-p", "127.0.0.1:8085:8085", "img"), "127.0.0.1", True),
        # 远程配置不认包
        (_remote("r", "https://x.example/mcp"), "x", False),
    ],
)
def test_a_configuration_serves_a_package_whatever_runner_or_version(
    config: MCPServerConfig, identifier: str, serves: bool
) -> None:
    assert config.serves_package(identifier) is serves


@pytest.mark.parametrize(
    ("config", "url", "serves"),
    [
        (_remote("n", "https://MCP.notion.com/mcp/"), "https://mcp.notion.com/mcp", True),
        (
            _remote("n", "https://mcp.notion.com/sse", transport="sse"),
            "https://mcp.notion.com/sse",
            True,
        ),
        # 同一主机的不同服务（Smithery）不算
        (
            _remote("s", "https://server.smithery.ai/@a/github/mcp"),
            "https://server.smithery.ai/@b/github/mcp",
            False,
        ),
        # 查询串是服务身份的一部分（Apify 按 tools= 区分）
        (_remote("a", "https://mcp.apify.com?tools=a"), "https://mcp.apify.com?tools=b", False),
        # 地址里有变量引用：认不出实际连哪
        (_remote("v", "https://${HOST}/mcp"), "https://mcp.notion.com/mcp", False),
        (_stdio("s", "npx", "https://mcp.notion.com/mcp"), "https://mcp.notion.com/mcp", False),
    ],
)
def test_a_configuration_serves_a_url(config: MCPServerConfig, url: str, serves: bool) -> None:
    assert config.serves_url(url) is serves


def _write(scope: ExtensionScope, *servers: MCPServerConfig) -> None:
    path = scope.mcp_servers_file
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(MCPConfiguration(servers=list(servers)).model_dump_json(), encoding="utf-8")


def test_servers_already_configured_here_are_named_outside_the_external_block(
    tmp_path: Path,
) -> None:
    """Notion 以别的名字、经 sse 地址配在系统级并测通；GitHub 镜像以别的版本配在工作区且停用。"""

    workspace = tmp_path / "workspace"
    system = ExtensionScope.system()
    notion = _remote("notion-official", "https://mcp.notion.com/sse", transport="sse")
    _write(system, notion)
    MCPMachineState.record_pass(ScopedMCPServer(system, notion), MCPServerCatalog())
    _write(
        ExtensionScope.workspace(workspace),
        _stdio(
            "gh",
            "docker",
            "run",
            "-i",
            "--rm",
            "ghcr.io/github/github-mcp-server:1.0.0",
            enabled=False,
        ),
    )
    tool = SearchMCPRegistryTool(_client())

    notion_result = tool.execute("notion", 3, _context(workspace))
    assert notion_result.status == "success"
    configured = notion_result.content.split("</registry_results>", 1)[1]
    assert (
        "- com.notion/mcp via https://mcp.notion.com/sse: configured as notion-official (system, status available)"
        in configured
    )
    assert "disabled: propose mcp_server_enabled" in configured
    assert "Do not add a second copy" in configured

    github_result = tool.execute("github", 3, _context(workspace))
    assert (
        "- io.github.github/github-mcp-server via ghcr.io/github/github-mcp-server:2.3.0: configured as gh "
        "(workspace, status disabled)"
    ) in github_result.content
    # 工作区的配置只在那个工作区里看得到
    elsewhere = tool.execute("github", 3, _context(tmp_path / "other"))
    assert "Already configured" not in elsewhere.content


def test_nothing_configured_adds_nothing(tmp_path: Path) -> None:
    _write(ExtensionScope.system(), _remote("other", "https://mcp.linear.app/mcp"))
    result = SearchMCPRegistryTool(_client()).execute("notion", 3, _context(tmp_path))
    assert result.status == "success"
    assert "Already configured" not in result.content
    assert result.content.rstrip().endswith("</registry_results>") is False  # 收尾句仍在块后
    assert "Could not read" not in result.content


def test_a_broken_local_configuration_does_not_fail_the_search(tmp_path: Path) -> None:
    path = ExtensionScope.system().mcp_servers_file
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text("{not json", encoding="utf-8")
    result = SearchMCPRegistryTool(_client()).execute("notion", 3, _context(tmp_path))
    assert result.status == "success"
    assert '"name": "com.notion/mcp"' in result.content
    assert "Could not read the local MCP configuration" in result.content
