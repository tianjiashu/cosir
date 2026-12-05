"""官方 MCP Registry（registry.modelcontextprotocol.io）客户端：按厂商或产品名查服务，厂商自己发布的排在前面。

为什么不照注册表的顺序给：注册表只按服务名做不区分大小写的子串匹配、按字母序返回，``github`` 会命中几千条
``io.github.*`` 的服务，GitHub 官方那条不在前 100 条里。可服务名的前半段是**注册表认证过的发布者**（发布说明：
``io.github.<账号或组织>`` 要用这个 GitHub 账号登录、组织要是 Owner；反写域名要过域名的 DNS / HTTP 验证），
「这是不是厂商自己发的」注册表数据里就有答案，所以按它排序，不在本地维护官方名单。

查询：每个词一次 ``version=latest``（旧版本由注册表在服务端去掉）、取满一页；这一页还有下一页（结果被截断）时
再查一次 ``词/``——它只命中发布者名以这个词结尾的服务，几条之内就有厂商本身。

响应是进程外输入：整体不是注册表 API 的形状时抛 :class:`MCPRegistryResponseError`；单个条目坏了只跳过它。
数据格式按 2025-12-11 的 server schema。
"""

from __future__ import annotations

import re
from dataclasses import dataclass
from typing import Any, Literal

from app.common.config.logging.logger import log
from app.core.tool.handler.mcp_registry.install_draft import InstallDraft, env_name
from app.common.http_proxy import proxied_client

REGISTRY_URL = "https://registry.modelcontextprotocol.io/v0/servers"
_TIMEOUT_SECONDS = 15.0
# 多词查询最多拆几个词（每个词 1 到 2 个请求）。
_MAX_WORDS = 3
# 注册表单页上限。
_PAGE_LIMIT = 100
_GITHUB_NAMESPACE = "io.github."
_OFFICIAL_META = "io.modelcontextprotocol.registry/official"
# 服务名里不说明「是什么」的词：去掉后剩下的才是服务的核心名（``github-mcp-server`` → ``github``）。
_FILLER_WORDS = frozenset({"mcp", "server"})
_NAME_WORD = re.compile(r"[a-z0-9]+")

# 一个词与一条服务的相关程度：发布者就是这个词，加上服务名上的一项（核心名就是这个词 > 服务名或标题含这个词）。
# 发布者一项比服务名上的任何一项都大：厂商自己发的排在别人起了同名的前面。
_PUBLISHER_MATCH = 3
_CORE_MATCH = 2
_NAME_MATCH = 1


class MCPRegistryResponseError(RuntimeError):
    """响应不是注册表 API 的形状：多半是代理、网关或认证页面答的，不是注册表。"""


@dataclass(frozen=True)
class RegistryPublisher:
    """服务名前半段（命名空间）表示的发布者：GitHub 账号或组织，或域名；注册表发布时已认证。"""

    kind: Literal["github", "domain"]
    identity: str
    # 能与查询词比对的段（小写）：GitHub 账号；域名去掉顶级域后的各段。
    labels: tuple[str, ...]

    @classmethod
    def from_namespace(cls, namespace: str) -> RegistryPublisher:
        if namespace.startswith(_GITHUB_NAMESPACE):
            owner = namespace[len(_GITHUB_NAMESPACE) :]
            return cls(kind="github", identity=owner, labels=(owner.lower(),))
        parts = namespace.split(".")
        return cls(
            kind="domain",
            identity=".".join(reversed(parts)),
            labels=tuple(part.lower() for part in parts[1:]),
        )

    @property
    def main_label(self) -> str:
        """最能代表发布者的一段：GitHub 账号，或域名的主体（``com.figma.mcp`` → ``figma``）。"""
        return self.labels[0] if self.labels else self.identity

    def describe(self) -> str:
        return (
            f"GitHub account {self.identity}"
            if self.kind == "github"
            else f"domain {self.identity}"
        )


@dataclass(frozen=True)
class RegistryServer:
    name: str
    title: str | None
    description: str
    publisher: RegistryPublisher
    website: str | None
    repository: str | None
    installs: tuple[InstallDraft, ...]

    @classmethod
    def from_entry(cls, server: dict[str, Any]) -> RegistryServer:
        """按 server schema 解析一条服务；字段缺失或类型不对时抛 ``KeyError`` / ``TypeError`` 等，由调用方跳过这条。"""

        name = str(server["name"])
        namespace, _, _ = name.partition("/")
        publisher = RegistryPublisher.from_namespace(namespace)
        slug = env_name(cls._core(name) or publisher.main_label)
        installs = [InstallDraft.for_remote(remote, slug) for remote in server.get("remotes") or []]
        installs += [
            InstallDraft.for_package(package, slug) for package in server.get("packages") or []
        ]
        repository = server.get("repository")
        return cls(
            name=name,
            title=server.get("title"),
            description=str(server.get("description") or ""),
            publisher=publisher,
            website=server.get("websiteUrl"),
            repository=repository.get("url") if isinstance(repository, dict) else None,
            installs=tuple(installs),
        )

    def relevance(self, word: str) -> int:
        """这个词与本服务的相关程度；0 表示只是碰巧匹配（如 ``io.github.`` 前缀里的 github），不算命中。

        发布者与服务名两项相加：反写域名认不出哪段是顶级域（``locker.github`` 是 github.locker 的发布者），
        只靠发布者会与 GitHub 官方同分，服务名也对得上的才排在最前。
        """

        publisher = _PUBLISHER_MATCH if word in self.publisher.labels else 0
        server_part = self.name.partition("/")[2].lower()
        if self._core(self.name) == word:
            name = _CORE_MATCH
        elif word in server_part or word in (self.title or "").lower():
            name = _NAME_MATCH
        else:
            name = 0
        return publisher + name

    def to_model(self) -> dict[str, object]:
        entry: dict[str, object] = {"name": self.name}
        if self.title:
            entry["title"] = self.title
        entry["description"] = self.description
        entry["publisher"] = self.publisher.describe()
        if self.repository:
            entry["repository"] = self.repository
        if self.website:
            entry["website"] = self.website
        entry["installs"] = [install.to_model() for install in self.installs]
        return entry

    @staticmethod
    def _core(name: str) -> str:
        """服务名后半段去掉 mcp / server 这类词后的核心名，词间用 ``-``；可能为空（``com.notion/mcp``）。"""
        words = _NAME_WORD.findall(name.partition("/")[2].lower())
        return "-".join(word for word in words if word not in _FILLER_WORDS)


class MCPRegistryClient:
    def __init__(self) -> None:
        self._http = proxied_client(timeout=_TIMEOUT_SECONDS)

    def search(self, query: str, limit: int) -> list[RegistryServer]:
        """按关键词查服务，按相关程度排序，与任何词都只是碰巧匹配的条目不返回。

        为什么拆词：注册表整串做子串匹配，``playwright browser`` 会是 0 条，模型却很自然地这么写。词按出现
        顺序取前 ``_MAX_WORDS`` 个；先比命中了几个词，再比各词得分之和，同分按首次出现的先后。

        异常: ``httpx.HTTPError``（网络或 HTTP 状态错误）、:class:`MCPRegistryResponseError`，由工具收成工具错误。
        """

        words = list(dict.fromkeys(query.lower().split()))[:_MAX_WORDS] or [query.lower()]
        found: dict[str, RegistryServer] = {}
        requests = skipped = 0
        for word in words:
            searches = [word]
            while searches:
                term = searches.pop(0)
                entries, truncated = self._page(term)
                requests += 1
                for entry in entries:
                    server = self._parse(entry)
                    if server is None:
                        skipped += 1
                    else:
                        found.setdefault(server.name, server)
                if truncated and term == word:
                    searches.append(f"{word}/")
        order = {name: index for index, name in enumerate(found)}
        ranked: list[tuple[int, int, int, RegistryServer]] = []
        for server in found.values():
            scores = [server.relevance(word) for word in words]
            hit = sum(1 for score in scores if score > 0)
            if hit:
                ranked.append((-hit, -sum(scores), order[server.name], server))
        servers = [server for *_, server in sorted(ranked, key=lambda item: item[:3])][:limit]
        log.info(
            "mcp_registry_searched",
            extra={
                "msg": "查询了 MCP 注册表",
                "data": {
                    "query": query,
                    "words": words,
                    "requests": requests,
                    "candidates": len(found),
                    "skipped": skipped,
                    "count": len(servers),
                },
            },
        )
        return servers

    def _page(self, term: str) -> tuple[list[object], bool]:
        """查一页最新版本；返回条目与「后面还有」。整体形状不对时抛 :class:`MCPRegistryResponseError`。"""

        response = self._http.get(
            REGISTRY_URL, params={"search": term, "version": "latest", "limit": _PAGE_LIMIT}
        )
        response.raise_for_status()
        try:
            payload = response.json()
        except ValueError as exc:
            raise MCPRegistryResponseError(
                "the MCP Registry answered with something that is not JSON"
            ) from exc
        servers = payload.get("servers") if isinstance(payload, dict) else None
        if not isinstance(servers, list):
            raise MCPRegistryResponseError("the MCP Registry answered without a server list")
        metadata = payload.get("metadata")
        truncated = isinstance(metadata, dict) and bool(metadata.get("nextCursor"))
        return servers, truncated

    @staticmethod
    def _parse(entry: object) -> RegistryServer | None:
        """一条结果；坏条目或已删除的返回 ``None``（调用方计数、写进查询日志），不拖垮整批。"""

        try:
            if not isinstance(entry, dict):
                raise TypeError("registry entry is not an object")
            official = (entry.get("_meta") or {}).get(_OFFICIAL_META) or {}
            if official.get("status") == "deleted":
                return None
            return RegistryServer.from_entry(entry["server"])
        except (KeyError, TypeError, AttributeError, ValueError):
            return None
