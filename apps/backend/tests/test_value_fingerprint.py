"""结构化值指纹：键顺序无关、列表顺序有关，算法用固定已知值钉住。

固定已知值是改造前（MCP 的 ``_fingerprint``、提议目标的 ``fingerprint`` 各自手写时）对同一输入算出的结果。
这些指纹已持久化（``mcp_machine_state.json`` 的测试记录、数据库里提议的 ``before_fingerprint``）：这里一旦失败，
说明规范化规则变了，已测试的 MCP 服务会全部变回「未测试」、已有提议会被判过期——要改规则先想清楚迁移。
"""

from __future__ import annotations

from app.common.value_fingerprint import value_fingerprint
from app.service.configuration.extension_scope import ExtensionScope
from app.service.configuration.mcp.configuration import MCPServerConfig, ScopedMCPServer

_VALUE = {"b": [1, "二", None, True], "a": {"y": 1.5, "x": "x"}}


def test_key_order_is_not_a_change_but_list_order_is() -> None:
    reordered = {"a": {"x": "x", "y": 1.5}, "b": [1, "二", None, True]}

    assert value_fingerprint(reordered) == value_fingerprint(_VALUE)
    assert value_fingerprint({**_VALUE, "b": [True, None, "二", 1]}) != value_fingerprint(_VALUE)
    assert value_fingerprint({**_VALUE, "c": None}) != value_fingerprint(_VALUE)


def test_persisted_fingerprints_keep_their_values() -> None:
    assert value_fingerprint(_VALUE) == "3652484241c6c4fedb9ad458bb1c97093cfcfd34a369b5ff48a4aa8767f5044e"
    # 提议目标不存在时的指纹（``ConfigurationTarget.fingerprint(None)``）。
    assert value_fingerprint(None) == "74234e98afe7498fb5daf1f36ac2d78acc339464f950703b8c019892f982b90b"


def test_mcp_definition_fingerprint_keeps_its_value_and_ignores_the_switch() -> None:
    config = MCPServerConfig(
        name="docs", command="npx", args=["-y", "docs-mcp"], env={"TOKEN": "${DOCS_TOKEN}", "MODE": "只读"}
    )
    disabled = config.model_copy(update={"enabled": False})
    expected = "5af04d8d64df75f0c7610c2e449c81afa121f2684ce7005b155da71781f9631a"

    assert ScopedMCPServer(ExtensionScope.system(), config).definition_fingerprint == expected
    assert ScopedMCPServer(ExtensionScope.system(), disabled).definition_fingerprint == expected
