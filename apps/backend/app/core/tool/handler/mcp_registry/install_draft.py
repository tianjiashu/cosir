"""把注册表里的一种安装方式翻译成 Cosir 的 MCP 服务配置草稿，交给模型照抄进 ``propose_configuration``。

为什么在这里翻译：拼 ``npx -y``、``docker run`` 的参数、把注册表模板里的 ``{token}`` 换成配置引用，都是机械规则，
留给模型就是最容易写错的那一步。草稿的字段与 ``propose_configuration`` 的 ``mcp_server`` 同名（name、transport、
command、args、env、url、headers；env 与 headers 是 key / value 列表），模型只需补上 scope、改名、声明密钥槽。

用户要给的值写成配置引用 ``${VAR}``（有默认值时 ``${VAR:-默认}``，规则见 ``configuration/variable_references``），
同时列进 ``inputs``：标了 ``secret`` 的对应密钥槽。哪些进草稿：

- 必填的、或注册表写死了值的（端口映射这类）进草稿；
- 可选又没有写死值的（多数可选环境变量、可选的 ``Authorization`` 头）不进，只在 ``inputs`` 里给出 ``add``：
  要用时加进草稿的那一段。可选的 ``Authorization`` 不进草稿还有一层原因：远程服务没带它时 Cosir 走 OAuth
  登录（``MCPServerConfiguration.uses_oauth``），带个空值反而登录不了。

变量名：环境变量直接用它自己的名字；请求头、参数与模板变量用「服务核心名_名字」（``GITHUB_TOKEN``），
因为配置引用的变量是全机共用的，``TOKEN`` 这样的名字会和别的服务撞。

数据格式按 2025-12-11 的 server schema。拼不出命令的包（cargo、mcpb、在本机起 HTTP 服务的包）``config`` 为
``None``，``note`` 说明要用户怎么做。字段类型不对时抛 ``KeyError`` / ``TypeError`` 等，由客户端跳过这条服务。
"""

from __future__ import annotations

import re
from collections.abc import Callable
from dataclasses import dataclass, field, replace
from typing import Any

# 包类型没有声明 runtimeHint 时的运行器（schema 的示例与各包类型的发布说明）。
_DEFAULT_RUNNERS = {"npm": "npx", "pypi": "uvx", "oci": "docker", "nuget": "dnx"}
_REMOTE_TRANSPORTS = {"streamable-http": "streamable_http", "sse": "sse"}
# 模板变量名：标识符（参数值里可能有 JSON 之类带花括号的字面内容，不当模板）。
_TEMPLATE = re.compile(r"\{([A-Za-z_][A-Za-z0-9_.-]*)\}")
_CAMEL_BOUNDARY = re.compile(r"(?<=[a-z0-9])(?=[A-Z])")
_NOT_NAME = re.compile(r"[^A-Za-z0-9]+")


def env_name(text: str) -> str:
    """任意名字 → 环境变量名（大写、下划线）：``workspaceId`` → ``WORKSPACE_ID``，``--port`` → ``PORT``。"""
    words = _NOT_NAME.sub("_", _CAMEL_BOUNDARY.sub("_", text)).strip("_")
    return words.upper() or "VALUE"


@dataclass(frozen=True)
class DraftInput:
    """草稿要用户给的一个值；``add`` 只有可选项才有：要用时加进草稿的那一段。"""

    variable: str
    description: str
    secret: bool
    required: bool
    default: str | None = None
    choices: tuple[str, ...] | None = None
    example: str | None = None
    add: dict[str, object] | None = None

    def to_model(self) -> dict[str, object]:
        entry: dict[str, object] = {"variable": self.variable, "description": self.description}
        if self.secret:
            entry["secret"] = True
        entry["required"] = self.required
        for key, value in (
            ("default", self.default),
            ("choices", list(self.choices) if self.choices else None),
            ("example", self.example),
            ("add", self.add),
        ):
            if value is not None:
                entry[key] = value
        return entry


@dataclass(frozen=True)
class InstallDraft:
    """一种安装方式：``kind`` 为 ``remote`` 或包类型（npm、pypi、oci……）。

    ``identifier`` 是它连的是什么：远程为注册表给的地址，包为包名（可能带版本，比对时由配置一侧去掉）。
    搜索拿它对照本机已有的配置（``MCPServerConfig.serves_url`` / ``serves_package``），不进给模型的草稿。
    """

    kind: str
    identifier: str
    config: dict[str, object] | None
    inputs: tuple[DraftInput, ...] = ()
    note: str | None = None

    @classmethod
    def for_remote(cls, remote: dict[str, Any], slug: str) -> InstallDraft:
        kind = str(remote["type"])
        identifier = str(remote["url"])
        transport = _REMOTE_TRANSPORTS.get(kind)
        if transport is None:
            return cls(
                kind="remote",
                identifier=identifier,
                config=None,
                note=f"Unsupported remote transport {kind}.",
            )
        draft = _DraftBuilder(slug)
        # url 里的变量缺了 url 就不成立：一律当必填。
        url = draft.url(identifier, remote.get("variables") or {})
        headers = []
        for header in remote.get("headers") or []:
            key = str(header["name"])
            value = draft.item(
                header,
                draft.variable(key),
                lambda text, key=key: {"headers": [{"key": key, "value": text}]},
            )
            if value is not None:
                headers.append({"key": key, "value": value})
        note = None
        if not any(header["key"].lower() == "authorization" for header in headers):
            note = (
                "Without an Authorization header, the user signs in with OAuth from the MCP configuration "
                "page when the server asks for it; add the header only to use a token instead."
            )
        config = draft.config(transport=transport, url=url, headers=headers)
        return cls(
            kind="remote", identifier=identifier, config=config, inputs=draft.inputs(), note=note
        )

    @classmethod
    def for_package(cls, package: dict[str, Any], slug: str) -> InstallDraft:
        kind = str(package["registryType"])
        identifier = str(package["identifier"])
        version = package.get("version")
        transport = package.get("transport") or {}
        if transport.get("type", "stdio") != "stdio":
            return cls(
                kind=kind,
                identifier=identifier,
                config=None,
                note=(
                    f"The package starts a local {transport.get('type')} server at {transport.get('url')}; "
                    "Cosir cannot start it. The user starts it (see the repository), then you add it as a "
                    "remote server at that URL."
                ),
            )
        runner = package.get("runtimeHint") or _DEFAULT_RUNNERS.get(kind)
        if runner is None:
            return cls(
                kind=kind,
                identifier=identifier,
                config=None,
                note=cls._manual_note(kind, identifier),
            )
        target = cls._target(kind, identifier, str(version) if version else None)
        draft = _DraftBuilder(slug)
        # 运行器的参数要放在包之前（docker 的选项在镜像名之前），可选的照样说清放在哪。
        runtime = draft.arguments(package.get("runtimeArguments") or [], before=target)
        package_args = draft.arguments(package.get("packageArguments") or [], before=None)
        env = []
        for variable in package.get("environmentVariables") or []:
            key = str(variable["name"])
            value = draft.item(
                variable,
                env_name(key),
                lambda text, key=key: {"env": [{"key": key, "value": text}]},
            )
            if value is not None:
                env.append({"key": key, "value": value})
        config = draft.config(
            transport="stdio",
            command=str(runner),
            args=cls._command_args(str(runner), target, runtime, package_args),
            env=env,
        )
        note = (
            "If the command the package installs is named differently from the package, run it as "
            f"uvx --from {target} <command>."
            if runner == "uvx"
            else None
        )
        return cls(
            kind=kind, identifier=identifier, config=config, inputs=draft.inputs(), note=note
        )

    def to_model(self) -> dict[str, object]:
        entry: dict[str, object] = {"kind": self.kind, "config": self.config}
        if self.inputs:
            entry["inputs"] = [item.to_model() for item in self.inputs]
        if self.note:
            entry["note"] = self.note
        return entry

    @staticmethod
    def _target(kind: str, identifier: str, version: str | None) -> str:
        """运行器认的包写法；镜像名自己带了标签或摘要时不再拼版本（注册表里 oci 的 identifier 常已带标签）。"""
        if version is None:
            return identifier
        if kind == "oci":
            tagged = ":" in identifier.rsplit("/", 1)[-1] or "@" in identifier
            return identifier if tagged else f"{identifier}:{version}"
        if kind == "pypi":
            return f"{identifier}=={version}"
        return f"{identifier}@{version}"

    @staticmethod
    def _command_args(
        runner: str, target: str, runtime: list[str], package_args: list[str]
    ) -> list[str]:
        if runner == "npx":
            # 不加 -y 时 npx 会停下来问要不要安装，MCP 服务进程没有人回答。
            prefix = [] if {"-y", "--yes"} & set(runtime) else ["-y"]
            return [*prefix, *runtime, target, *package_args]
        if runner == "docker":
            # -i 保持 stdin 打开（stdio 传输靠它），--rm 让每次退出不留容器。
            return ["run", "-i", "--rm", *runtime, target, *package_args]
        if runner == "dnx":
            # 同 npx 的 -y；包自己的参数要在 -- 之后。
            return [*runtime, target, "--yes", *(["--", *package_args] if package_args else [])]
        return [*runtime, target, *package_args]

    @staticmethod
    def _manual_note(kind: str, identifier: str) -> str:
        if kind == "cargo":
            return (
                f"Install it once with cargo install {identifier}, "
                "then use the installed binary name as the command."
            )
        if kind == "mcpb":
            return (
                f"A prebuilt bundle ({identifier}): the user downloads and unpacks it, "
                "then the command is the binary inside. See the repository."
            )
        return f"No known way to run a {kind} package; see the repository for how to start it."


@dataclass
class _DraftBuilder:
    """一份草稿的拼装状态：按服务核心名起变量名、收集 ``inputs``（同名只留一条，有一处必填就算必填）。"""

    slug: str
    _inputs: dict[str, DraftInput] = field(default_factory=dict)

    def variable(self, raw: str) -> str:
        name = env_name(raw)
        return (
            name if name == self.slug or name.startswith(f"{self.slug}_") else f"{self.slug}_{name}"
        )

    def config(
        self,
        *,
        transport: str,
        command: str | None = None,
        args: list[str] | None = None,
        env: list[dict[str, str]] | None = None,
        url: str | None = None,
        headers: list[dict[str, str]] | None = None,
    ) -> dict[str, object]:
        return {
            "name": self.slug.lower().replace("_", "-"),
            "transport": transport,
            "command": command,
            "args": args or [],
            "env": env or [],
            "url": url,
            "headers": headers or [],
        }

    def inputs(self) -> tuple[DraftInput, ...]:
        return tuple(self._inputs.values())

    def arguments(self, specs: list[dict[str, Any]], *, before: str | None) -> list[str]:
        """命令行参数：进草稿的拼成 token 返回；可选的记进 inputs，``add`` 写明 token 与插入位置。"""

        tokens: list[str] = []
        for spec in specs:
            named = spec.get("type") == "named"
            flag = str(spec["name"]) if named else None
            own = self.variable(flag if flag else str(spec.get("valueHint") or "arg"))

            def rendered(text: str, flag: str | None = flag) -> list[str]:
                return [flag, text] if flag else [text]

            def addition(text: str, rendered=rendered) -> dict[str, object]:
                fragment: dict[str, object] = {"args": rendered(text)}
                if before is not None:
                    fragment["before"] = before
                return fragment

            value = self.item(spec, own, addition)
            if value is not None:
                tokens += rendered(value)
        return tokens

    def item(
        self, spec: dict[str, Any], variable: str, addition: Callable[[str], dict[str, object]]
    ) -> str | None:
        """一个环境变量、请求头或参数的值；不进草稿时返回 ``None``（已记进 inputs，带 ``add``）。

        注册表写了值（可含 ``{变量}`` 模板）：照写，只有依赖了可选又没默认值的变量时才算可选。
        没写值：值由用户给，记成 ``variable``；只有必填才进草稿，否则服务用它自己的缺省。
        """

        value = spec.get("value")
        if value is not None:
            filled = self.fill(str(value), spec.get("variables") or {}, spec)
            included = not filled.optional
            for name, variable_spec, required in filled.used:
                self._record(
                    name,
                    variable_spec,
                    spec,
                    required=included and required,
                    add=None if included else addition(filled.text),
                )
            return filled.text if included else None
        default = spec.get("default")
        text = self._reference(variable, default)
        included = bool(spec.get("isRequired"))
        self._record(
            variable,
            spec,
            spec,
            required=included and default is None,
            add=None if included else addition(text),
        )
        return text if included else None

    def url(self, template: str, variables: dict[str, Any]) -> str:
        """远程地址：模板变量缺了地址就不成立，一律进草稿；没有默认值的都是必填。"""

        filled = self.fill(template, variables, {}, always=True)
        for name, variable_spec, required in filled.used:
            self._record(name, variable_spec, variable_spec, required=required, add=None)
        return filled.text

    def fill(
        self,
        template: str,
        variables: dict[str, Any],
        owner: dict[str, Any],
        *,
        always: bool = False,
    ) -> _Filled:
        """把模板里的 ``{名字}`` 换成配置引用。

        schema 说 ``variables`` 里没有的名字原样保留，可真实数据里有发布者只写模板不写定义（Smithery 的
        ``Bearer {smithery_api_key}``），原样保留就会把字面的 ``{smithery_api_key}`` 发给服务。所以没定义的名字
        当作这一项（``owner``）本身要用户给的值：说明、是否密钥、是否必填都取这一项的。
        """

        used: list[tuple[str, dict[str, Any], bool]] = []
        optional = False
        undefined = {key: owner.get(key) for key in ("description", "isSecret", "isRequired")}

        def substitute(match: re.Match[str]) -> str:
            nonlocal optional
            key = match.group(1)
            spec = variables.get(key)
            if not isinstance(spec, dict):
                spec = undefined
            name = self.variable(key)
            default = spec.get("default")
            optional = optional or (not (always or spec.get("isRequired")) and default is None)
            used.append((name, spec, default is None))
            return self._reference(name, default)

        return _Filled(_TEMPLATE.sub(substitute, template), optional, used)

    @staticmethod
    def _reference(variable: str, default: object) -> str:
        return f"${{{variable}}}" if default is None else f"${{{variable}:-{default}}}"

    def _record(
        self,
        variable: str,
        spec: dict[str, Any],
        owner: dict[str, Any],
        *,
        required: bool,
        add: dict[str, object] | None,
    ) -> None:
        """记一条 input；``owner`` 是变量所在的那一项（环境变量、请求头、参数），说明与密钥标记缺时取它的。"""

        known = self._inputs.get(variable)
        if known is not None:
            if required and not known.required:
                self._inputs[variable] = replace(known, required=True, add=None)
            return
        choices = spec.get("choices")
        default = spec.get("default")
        self._inputs[variable] = DraftInput(
            variable=variable,
            description=str(spec.get("description") or owner.get("description") or ""),
            secret=bool(spec.get("isSecret") or owner.get("isSecret")),
            required=required,
            default=None if default is None else str(default),
            choices=tuple(str(choice) for choice in choices) if choices else None,
            example=spec.get("placeholder"),
            add=add,
        )


@dataclass(frozen=True)
class _Filled:
    """模板填好后的文本；``optional`` 为真表示依赖了可选又没有默认值的变量；``used`` 是（变量名, 定义, 是否必填）。"""

    text: str
    optional: bool
    used: list[tuple[str, dict[str, Any], bool]]
