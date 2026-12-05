"""Terminal Worker（Rust）与后端（Python）两侧同值的协议常量：任一侧单改，另一侧就会把合法输入当成
协议错误（帧、输入、尺寸）、误判后端已不在（心跳），把没探出结论的沙箱当成本机不支持（探测退出码），或对没有集成脚本的 shell 等命令边界。
沙箱的平台事实（能否落实用户放行、有没有私有回环）由 Worker 各平台文件声明、后端 ``HostPlatform`` 镜像：
一侧单改，配置页、模型通知与 Worker 实际行为就会说不同的话。

只读 Rust 源码里的常量定义，不编译 worker；常量的表达式限于整数乘法与 ``Duration::from_secs``。
"""

from __future__ import annotations

import re
from pathlib import Path

import pytest

from app.common.config.constant import Constant
from app.common.host_platform import HostPlatform
from app.tools.terminal_runtime.session.shell_resolver import INTEGRATED_SHELLS
from tests.platform_marks import cross_platform

pytestmark = cross_platform

WORKER_SRC = Path(__file__).resolve().parents[2] / "terminal-worker" / "src"


def _rust_const(file: str, name: str) -> str:
    match = re.search(rf"const {name}: [^=]+= ([^;]+);", (WORKER_SRC / file).read_text())
    assert match is not None, f"{name} not found in {file}"
    return match.group(1).strip()


def _rust_int(file: str, name: str) -> int:
    expression = _rust_const(file, name)
    if seconds := re.fullmatch(r"Duration::from_secs\((\d+)\)", expression):
        return int(seconds.group(1))
    assert re.fullmatch(r"\d+( \* \d+)*", expression), f"{name} = {expression} is not a plain product"
    product = 1
    for factor in expression.split(" * "):
        product *= int(factor)
    return product


@pytest.mark.parametrize(
    ("file", "rust_name", "python_value"),
    [
        ("protocol/mod.rs", "MAX_FRAME_BYTES", Constant.Terminal.MAX_FRAME_BYTES),
        ("protocol/mod.rs", "MAX_OUTPUT_CHUNK_BYTES", Constant.Terminal.MAX_WORKER_OUTPUT_CHUNK_BYTES),
        ("protocol/mod.rs", "MAX_AGENT_INPUT_BYTES", Constant.Terminal.MAX_AGENT_INPUT_BYTES),
        ("protocol/mod.rs", "MAX_RAW_INPUT_BYTES", Constant.Terminal.MAX_RAW_INPUT_BYTES),
        ("session/geometry.rs", "MIN_ROWS", Constant.Terminal.MIN_ROWS),
        ("session/geometry.rs", "MAX_ROWS", Constant.Terminal.MAX_ROWS),
        ("session/geometry.rs", "MIN_COLS", Constant.Terminal.MIN_COLS),
        ("session/geometry.rs", "MAX_COLS", Constant.Terminal.MAX_COLS),
        ("sandbox/mod.rs", "PROBE_REFUSED_EXIT", Constant.Terminal.SANDBOX_PROBE_REFUSED_EXIT),
    ],
)
def test_worker_and_backend_share_the_limit(file: str, rust_name: str, python_value: int) -> None:
    assert _rust_int(file, rust_name) == python_value


def test_heartbeat_interval_fits_three_times_into_the_worker_timeout() -> None:
    timeout = _rust_int("worker/mod.rs", "HEARTBEAT_TIMEOUT")
    assert timeout >= Constant.Terminal.WORKER_HEARTBEAT_SECONDS * 3


def test_worker_and_backend_integrate_the_same_shells() -> None:
    shells = re.findall(r'"([^"]+)"', _rust_const("session/shell_integration/mod.rs", "INTEGRATED_SHELLS"))
    assert frozenset(shells) == INTEGRATED_SHELLS


def _rust_bool(file: str, name: str) -> bool:
    # 只按名字匹配定义，不假设上一行是注释还是属性（如 ``#[allow(dead_code)]``）。
    value = _rust_const(file, name)
    assert value in ("true", "false"), f"{name} = {value} is not a bool literal"
    return value == "true"


@pytest.mark.parametrize(
    ("file", "platform_id"),
    [
        ("sandbox/macos.rs", "darwin"),
        ("sandbox/linux.rs", "linux"),
        ("sandbox/windows.rs", "win32"),
    ],
)
def test_worker_and_backend_agree_on_sandbox_platform_facts(file: str, platform_id: str) -> None:
    platform = HostPlatform.of(platform_id)
    assert _rust_bool(file, "GRANTS_ENFORCEABLE") == platform.sandbox_grants_enforceable
    assert _rust_bool(file, "PRIVATE_LOOPBACK") == platform.sandbox_private_loopback
