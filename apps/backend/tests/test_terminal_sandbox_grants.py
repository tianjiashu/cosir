"""终端沙箱放行：数据契约的取值规则、配置文件的按字段合并、命令启动时的展开与失败即关闭、HTTP 映射。

规则落进 Seatbelt 后是否真的生效由 Rust 原生测试覆盖（``sandbox_permissions.rs``）。
"""

import pytest
from fastapi.testclient import TestClient
from pydantic import ValidationError

from app.app import app
from app.models.terminal_sandbox_grants import TerminalSandboxGrants
from app.service.configuration import terminal_sandbox_grants as grants_service
from app.tools.terminal_runtime.permissions.sandbox_capability import SandboxCapability
from app.common.path.system_cosir import system_terminal_sandbox_grants_file
from tests.http_test_support import TRUSTED_HEADERS
from tests.platform_marks import cross_platform, switch_platform

pytestmark = cross_platform


@pytest.fixture
def macos(monkeypatch):
    switch_platform(monkeypatch, "darwin")


@pytest.mark.parametrize(
    "name", ["*", "com*", "com.apple.*", "COM.APPLE.Security*", "bad name", "a.b**"]
)
def test_rejects_malformed_or_overly_broad_mach_services(name):
    with pytest.raises(ValidationError):
        TerminalSandboxGrants(mach_services=(name,))


def test_accepts_exact_system_services_and_vendor_prefixes():
    grants = TerminalSandboxGrants(
        mach_services=("com.apple.pasteboard.1", "com.citrolabs.*", "com.citrolabs.*")
    )
    assert grants.mach_services == ("com.apple.pasteboard.1", "com.citrolabs.*")


def test_socket_entries_are_absolute_or_start_with_a_variable():
    TerminalSandboxGrants(unix_sockets=("/var/run/docker.sock", "${SSH_AUTH_SOCK}"))
    with pytest.raises(ValidationError):
        TerminalSandboxGrants(unix_sockets=("run/docker.sock",))


def test_grants_only_take_effect_where_they_can_be_enforced(monkeypatch):
    grants = TerminalSandboxGrants(localhost=True)
    switch_platform(monkeypatch, "linux")
    assert grants.in_effect().empty
    switch_platform(monkeypatch, "darwin")
    assert grants.in_effect() == grants


@pytest.mark.parametrize(("platform", "expected"), [("darwin", True), ("linux", False), ("win32", False)])
@pytest.mark.parametrize("status", ["supported", "unsupported", "inconclusive"])
def test_capability_says_whether_grants_can_be_honored(monkeypatch, platform, expected, status):
    # 配置页按它显示「终端沙箱」：只看平台，探测有没有结论都不影响，标签不会因一次没探出来而消失。
    switch_platform(monkeypatch, platform)
    capability = SandboxCapability(status=status)
    assert capability.model_dump()["grants_enforceable"] is expected


def test_update_merges_only_the_given_fields_into_the_latest_file(macos):
    grants_service.update_grants({"mach_services": ["com.citrolabs.*"]})
    # 外部改过文件：没在这次请求里的字段以文件为准，不被页面上的旧值覆盖。
    path = system_terminal_sandbox_grants_file()
    path.write_text(path.read_text().replace('"localhost": false', '"localhost": true'))
    merged = grants_service.update_grants({"apple_events": True})
    assert merged == TerminalSandboxGrants(
        mach_services=("com.citrolabs.*",), localhost=True, apple_events=True
    )
    assert grants_service.read_grants() == merged


def test_invalid_update_leaves_the_file_untouched(macos):
    grants_service.update_grants({"localhost": True})
    with pytest.raises(ValidationError):
        grants_service.update_grants({"mach_services": ["*"]})
    assert grants_service.read_grants() == TerminalSandboxGrants(localhost=True)


def test_a_corrupt_file_grants_nothing_instead_of_failing_commands(macos):
    path = system_terminal_sandbox_grants_file()
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text("{not json")
    assert grants_service.grants_in_effect().empty
    assert grants_service.grants_for_command({}).empty


def test_socket_variables_expand_per_command_and_skip_what_cannot(macos, tmp_path):
    real = tmp_path / "agent.sock"
    link = tmp_path / "link"
    link.symlink_to(tmp_path)
    grants_service.update_grants(
        {"unix_sockets": ["${SSH_AUTH_SOCK}", "${MISSING_SOCK}", "${CODING_AGENT_HOST_TOKEN}"]}
    )
    environ = {"SSH_AUTH_SOCK": str(link / "agent.sock"), "CODING_AGENT_HOST_TOKEN": "/secret"}
    grants = grants_service.grants_for_command(environ)
    # 变量展开后解析成真实路径（Seatbelt 按真实路径匹配）；没设置的、宿主契约变量都跳过。
    assert grants.unix_sockets == (str(real.resolve()),)


def test_http_reads_and_patches_by_field(macos):
    client = TestClient(app, headers=TRUSTED_HEADERS)
    assert client.get("/configuration/terminal-sandbox-grants").json() == {
        "mach_services": [], "unix_sockets": [], "localhost": False, "apple_events": False,
    }
    response = client.patch("/configuration/terminal-sandbox-grants", json={"localhost": True})
    assert response.status_code == 200
    assert response.json()["localhost"] is True
    rejected = client.patch("/configuration/terminal-sandbox-grants", json={"mach_services": ["com.apple.*"]})
    assert rejected.status_code == 400
