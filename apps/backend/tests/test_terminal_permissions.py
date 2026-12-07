"""执行批准、路径策略和沙箱外观察的行为回归；原生隔离另由 Rust 测试覆盖。"""

import subprocess
import sys
import threading
import time
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
from types import SimpleNamespace

import pytest

from app.common.host_platform import HostPlatform
from app.core.permission.protected_paths import ProtectedPaths
from app.core.session_actor import SessionActor
from app.core.tool.schemas import ToolExecutionContext
from app.core.tool.terminal_approval.terminal_approval_registry import terminal_approvals
from app.core.workflow.cancel.stop_cause import StopCause
from app.core.workflow.execution_state.run_mailbox import RunMailbox
from app.models.session.session_command_errors import SessionCommandConflictError
from app.models.session.session_kind import SessionType
from app.models.terminal_sandbox_grants import TerminalSandboxGrants
from app.session_runtime.session_runtime_space_registry import session_runtime_spaces
from app.tools.terminal_runtime.command.execution_result import ExecutionResult
from app.tools.terminal_runtime.permissions import execution_policy as policy_module
from app.tools.terminal_runtime.permissions.execution_policy import TerminalExecutionPolicy
from app.tools.terminal_runtime.permissions.sandbox_capability import (
    SandboxCapability,
    WorkerSandbox,
)
from app.tools.tool_handler.terminal import execute_terminal as module
from app.tools.tool_handler.terminal.execute_terminal import ExecuteTerminalTool
from tests.platform_marks import cross_platform
from tests.terminal_test_support import requires_terminal_worker, terminal_worker_path

pytestmark = cross_platform


@pytest.fixture
def terminal(tmp_path, monkeypatch):
    workspace = tmp_path / "workspace"
    workspace.mkdir()
    (workspace / ".cosir").mkdir()
    data = tmp_path / "data"
    scratch = data / "scratch" / "1"
    scratch.mkdir(parents=True)
    monkeypatch.setattr(policy_module, "system_cosir_dir", lambda: data)
    monkeypatch.setattr(
        ProtectedPaths,
        "readable_roots",
        staticmethod(lambda: (data / "skills", data / "scratch", data / "attachments")),
    )
    monkeypatch.setattr(module, "grants_for_command", lambda: TerminalSandboxGrants())
    monkeypatch.setattr(module, "worker_sandbox", SimpleNamespace(settle=lambda: SandboxCapability(status="supported")))
    monkeypatch.setattr(module.LiveOutputChannel, "open", lambda _: None)
    from app.service import depends

    monkeypatch.setattr(
        depends,
        "get_session_service",
        lambda: SimpleNamespace(
            get_session=lambda _: SimpleNamespace(
                id=1, title="主会话", session_type=SessionType.USER, deriver_session_id=None
            ),
            display_session_id=lambda _: 1,
        ),
    )
    space = SimpleNamespace(session_id=1, mailbox=RunMailbox(), operation=threading.RLock)
    space.actor = SessionActor(space)
    monkeypatch.setattr(session_runtime_spaces, "get_or_create", lambda _: space)
    calls = []

    class Backend:
        def execute(self, command, cwd, timeout, output, **kwargs):
            calls.append((command, cwd, kwargs["policy"]))
            return ExecutionResult(end="exited", exit_code=0)

        def stop(self):
            pass

    monkeypatch.setattr(module, "LocalExecutionBackend", Backend)
    context = ToolExecutionContext(
        session_id=1,
        workspace_id=1,
        workspace_root=workspace,
        step_id="step-1",
        run_id=1, turn=1,
        tool_call_id="original-call",
    )
    terminal_approvals.close()
    terminal_approvals.set_listener(None)
    yield workspace, data, scratch, context, calls
    terminal_approvals.close()


def pending():
    deadline = time.monotonic() + 3
    while not terminal_approvals.views(1):
        assert time.monotonic() < deadline
        time.sleep(0.01)
    return terminal_approvals.views(1)[0]


def test_approval_runs_the_original_call_once_with_an_escalated_sandbox(terminal):
    workspace, data, scratch, context, calls = terminal
    with ThreadPoolExecutor() as pool:
        future = pool.submit(
            ExecuteTerminalTool().execute,
            command="original-command",
            escalation="in_sandbox",
            intent="Fetch dependency",
            execution_context=context,
        )
        request = pending()
        assert calls == []
        assert request["command"] == "original-command"
        # 审批卡的说明就是调用意图，与调用行同一个名字。
        assert request["intent"] == "Fetch dependency"
        with pytest.raises(SessionCommandConflictError):
            terminal_approvals.decide(999, request["id"], "approve")
        terminal_approvals.decide(1, request["id"], "approve")
        assert future.result(5).status == "success"
        with pytest.raises(SessionCommandConflictError):
            terminal_approvals.decide(1, request["id"], "approve")
    assert len(calls) == 1
    assert calls[0][0] == "original-command"
    assert calls[0][2].network is True
    assert "/" in calls[0][2].writable_roots
    assert not calls[0][2].can_read(data / "secret")


@pytest.mark.parametrize("decision", ["reject", "cancel"])
def test_reject_or_cancel_cannot_start_a_command(terminal, decision):
    *_, context, calls = terminal
    with ThreadPoolExecutor() as pool:
        future = pool.submit(
            ExecuteTerminalTool().execute,
            command="never-run",
            escalation="in_sandbox",
            intent="Access service",
            execution_context=context,
        )
        request = pending()
        if decision == "reject":
            terminal_approvals.decide(1, request["id"], "reject")
        else:
            terminal_approvals.cancel_originated(1, StopCause.USER_STOPPED_SESSION)
        assert future.result(5).status in {"error", "cancelled"}
    assert calls == []
    assert terminal_approvals.views(1) == []


def test_escalation_opens_network_and_writes_but_keeps_control_data_protected(terminal, tmp_path):
    """升级一次给足网络与工作区外写入；系统数据仍禁读写、控制目录仍只读，只有本会话 scratch 可写。"""
    workspace, data, scratch, _, _ = terminal
    policy = TerminalExecutionPolicy.for_command(
        mode="request_approval",
        workspace=workspace,
        scratch=scratch,
        escalation="in_sandbox",
        grants=TerminalSandboxGrants(),
    )
    # 强制执行在 Rust（见 sandbox_permissions.rs）；这里钉住交给它的事实。
    assert policy.network is True and "/" in policy.writable_roots
    assert str(scratch.resolve()) in policy.writable_exceptions
    assert str(data.resolve()) in policy.denied_read and not policy.can_read(data / "secret")
    readonly = set(policy.readonly_roots)
    assert {str(data.resolve()), str((workspace / ".cosir").resolve())} <= readonly
    # 运行后端的解释器也是控制程序：升级授写 ``/`` 时不能被改写。
    assert str(Path(sys.base_prefix).resolve()) in readonly


# 目的：沙箱终端的读例外与文件工具同一份登记（``ProtectedPaths.readable_roots``），加一个口子两边一起生效；
# 潜在缺陷：两边各写一份清单，附件库对文件工具可读、终端却读不到（或反过来）。
def test_sandbox_read_exceptions_come_from_the_protected_paths_registry(terminal, tmp_path):
    workspace, _, scratch, _, _ = terminal
    data = tmp_path / "data"
    (data / "attachments").mkdir()
    policy = TerminalExecutionPolicy.for_command(
        mode="request_approval",
        workspace=workspace,
        scratch=scratch,
        escalation=None,
        grants=TerminalSandboxGrants(),
    )
    # 还不存在的目录（这里的 skills）不交给沙箱：没有东西可读，路径校验也要求真实存在。
    assert policy.readable_exceptions == tuple(
        str(path.resolve()) for path in ProtectedPaths.readable_roots() if path.is_dir()
    )
    assert str((data / "attachments").resolve()) in policy.readable_exceptions
    assert str((data / "attachments").resolve()) not in policy.writable_exceptions


def test_default_sandbox_keeps_network_off_and_writes_inside_the_root(terminal, tmp_path):
    workspace, _, scratch, _, _ = terminal
    policy = TerminalExecutionPolicy.for_command(
        mode="request_approval",
        workspace=workspace,
        scratch=scratch,
        escalation=None,
        grants=TerminalSandboxGrants(),
    )
    assert policy.network is False
    assert policy.writable_roots == (str(workspace.resolve()),)


def test_full_access_needs_no_approval(terminal):
    from dataclasses import replace

    *_, context, calls = terminal
    result = ExecuteTerminalTool().execute(
        command="native-command",
        escalation="in_sandbox",
        execution_context=replace(context, read_terminal_mode=lambda: "full_access"),
    )
    assert result.status == "success"
    assert len(calls) == 1 and calls[0][2].full_access
    assert terminal_approvals.views(1) == []


def test_no_sandbox_escalation_needs_approval_and_drops_the_sandbox(terminal):
    """不进沙箱的策略是 full_access，批准却不能因此被跳过：批准看会话模式与档位，不看策略。"""
    *_, context, calls = terminal
    with ThreadPoolExecutor() as pool:
        future = pool.submit(
            ExecuteTerminalTool().execute,
            command="ego-browser nodejs -e 1",
            escalation="no_sandbox",
            intent="Drive the local browser app",
            execution_context=context,
        )
        request = pending()
        assert calls == []
        assert request["escalation"] == "no_sandbox"
        terminal_approvals.decide(1, request["id"], "approve")
        assert future.result(5).status == "success"
    assert len(calls) == 1 and calls[0][2].full_access


def test_sandboxed_policy_carries_the_user_grants_and_unsandboxed_ones_do_not(terminal, monkeypatch):
    workspace, _, scratch, _, _ = terminal
    grants = TerminalSandboxGrants(mach_services=("com.citrolabs.*",), localhost=True)
    common = dict(workspace=workspace, scratch=scratch, grants=grants)
    for escalation in (None, "in_sandbox"):
        policy = TerminalExecutionPolicy.for_command(mode="request_approval", escalation=escalation, **common)
        assert policy.grants == grants
    for mode, escalation in (("request_approval", "no_sandbox"), ("full_access", None)):
        policy = TerminalExecutionPolicy.for_command(mode=mode, escalation=escalation, **common)
        assert policy.full_access and policy.grants.empty
    # 交给 Worker 的 wire 与 Rust 的 SandboxGrants 字段一一对应。
    wire = TerminalExecutionPolicy.for_command(mode="request_approval", escalation=None, **common).model_dump(mode="json")
    assert wire["grants"] == {
        "mach_services": ["com.citrolabs.*"],
        "unix_sockets": [],
        "localhost": True,
        "apple_events": False,
    }


def test_cancel_racing_with_approval_reports_the_actual_winner(monkeypatch, tmp_path):
    from app.core.tool.terminal_approval.terminal_approval_registry import TerminalApprovalRegistry

    registry = TerminalApprovalRegistry()
    request = registry.request(  # noqa: S604 - 登记权限请求，不调用 shell
        origin_session_id=1,
        display_session_id=1,
        run_id=1,
        tool_call_id="call",
        command="original",
        shell="sh",
        cwd=str(tmp_path),
        intent="test",
        escalation="in_sandbox",
        origin_title="测试会话",
    )
    cancel = registry.cancel

    def approve_before_cancel(value, cause):
        registry.decide(1, request.request_id, "approve")
        return cancel(value, cause)

    monkeypatch.setattr(registry, "cancel", approve_before_cancel)
    # 批准赢得裁决时，调用方必须继续走既有的执行取消链，不能误报已停止。
    assert registry.cancel_call(1, "call", StopCause.USER_STOPPED_CALL) is False
    assert request.decision == "approve"


def test_effective_mode_is_the_strictest_along_ownership_and_applies_at_once(isolated_storage, tmp_path):
    """终端权限归会话：子 Agent 取所有权祖先中最严的那个，父会话降权立即对它生效，不需要它静止。"""
    from app.service import depends
    from app.storage.crud.session_crud import SessionCrud
    from app.storage.crud.workspace_crud import WorkspaceCrud

    workspace = WorkspaceCrud().create("test", str(tmp_path))
    sessions = SessionCrud()
    parent = sessions.create(workspace.id, "parent", terminal_permission_mode="full_access")
    child = sessions.create(
        workspace.id,
        "child",
        session_type=SessionType.DELEGATED,
        deriver_session_id=parent.id,
        terminal_permission_mode="full_access",
    )
    service = depends.get_session_service()
    assert service.effective_terminal_mode(child.id) == "full_access"
    sessions.set_terminal_permission_mode(parent.id, "request_approval")
    assert service.effective_terminal_mode(child.id) == "request_approval"
    sessions.set_terminal_permission_mode(parent.id, "full_access")
    assert service.effective_terminal_mode(child.id) == "full_access"
    assert service.derivation_root_id(child.id) == parent.id


@pytest.mark.parametrize(
    ("known", "default", "approval_allowed"),
    [
        (SandboxCapability(status="unsupported", reason="no seatbelt"), "full_access", False),
        # 还没探出确定结论（含这次没结论，它不进缓存）：不降级。
        (None, "request_approval", True),
        (SandboxCapability(status="supported"), "request_approval", True),
    ],
)
def test_default_mode_and_switching_share_the_known_unsupported_rule(
    isolated_storage, tmp_path, monkeypatch, known, default, approval_allowed
):
    """新会话的默认权限与切换校验读同一条规则：只有本机确定不支持沙箱时才落在完全访问、拒绝请求批准。"""
    from app.service import depends
    from app.service.session import session_service as service_module
    from app.storage.crud.workspace_crud import WorkspaceCrud

    monkeypatch.setattr(service_module, "worker_sandbox", SimpleNamespace(peek=lambda: known))
    workspace = WorkspaceCrud().create("test", str(tmp_path))
    service = depends.get_session_service()
    session = service.create_session(workspace.id, "s")
    assert session.terminal_permission_mode == default
    if approval_allowed:
        service.set_terminal_permission_mode(session.id, "request_approval")
    else:
        with pytest.raises(SessionCommandConflictError):
            service.set_terminal_permission_mode(session.id, "request_approval")


def test_session_send_refuses_a_broader_session_outside_its_tree(isolated_storage, tmp_path):
    """低权限会话不能借另一棵树里权限更宽的会话之手执行；同一棵树里（派生方与子 Agent）不受限。"""
    from app.core.tool.session_management.session_send import SessionSendTool
    from app.storage.crud.session_crud import SessionCrud
    from app.storage.crud.workspace_crud import WorkspaceCrud

    workspace = WorkspaceCrud().create("test", str(tmp_path))
    sessions = SessionCrud()
    restricted = sessions.create(workspace.id, "restricted", terminal_permission_mode="request_approval")
    broad = sessions.create(workspace.id, "broad", terminal_permission_mode="full_access")
    context = ToolExecutionContext(
        session_id=restricted.id,
        workspace_id=workspace.id,
        workspace_root=tmp_path,
        step_id="s",
        run_id=1, turn=1,
        read_terminal_mode=lambda: "request_approval",
    )
    tool = SessionSendTool()
    assert tool._outranks_sender(sessions.get(broad.id), context) is True
    child = sessions.create(
        workspace.id,
        "child",
        session_type=SessionType.DELEGATED,
        deriver_session_id=broad.id,
        terminal_permission_mode="full_access",
    )
    from dataclasses import replace

    child_context = replace(context, session_id=child.id)
    # 子 Agent 给自己的派生方发消息：同一棵树，不按权限拦。
    assert tool._outranks_sender(sessions.get(broad.id), child_context) is False


def test_terminal_notice_follows_the_effective_mode_and_is_not_repeated(monkeypatch):
    from app.core.workflow.execution_state.execution_scope import execution_scope
    from app.core.workflow.notices import request_notices as module
    from app.models.message_context.message_metadata.user_message_metadata import NoticeEntry
    from app.service import depends

    mode = {"value": "request_approval"}
    monkeypatch.setattr(
        depends,
        "get_session_service",
        lambda: SimpleNamespace(effective_terminal_mode=lambda _id: mode["value"]),
    )
    rc = SimpleNamespace(
        session=SimpleNamespace(id=3),
        workspace=SimpleNamespace(root_path="/workspace"),
    )
    latest: dict[str, object] = {"entry": None}
    context = SimpleNamespace(latest_notice=lambda _kind: latest["entry"])
    with execution_scope(rc, context):
        notice = module._terminal_permissions()
        assert notice is not None and "request_approval" in notice.content
        assert "/workspace" in notice.content and "see escalation" in notice.content
        latest["entry"] = (1, NoticeEntry.model_validate(notice.entry().model_dump()))
        # 跨 Run 也不重发：基准是模型上次看到的权限与放行。
        assert module._terminal_permissions() is None
        mode["value"] = "full_access"
        changed = module._terminal_permissions()
        assert changed is not None and "full_access" in changed.content


@pytest.mark.parametrize(("platform_id", "private_loopback"), [("linux", True), ("darwin", False)])
def test_terminal_notice_tells_whether_the_sandbox_has_a_private_loopback(
    monkeypatch, use_platform, platform_id, private_loopback
):
    """Linux 的默认沙箱能用自己的回环：不说，模型会为了跑起本地服务的测试去申请提权。"""
    from app.core.workflow.execution_state.execution_scope import execution_scope
    from app.core.workflow.notices import request_notices as module
    from app.models.session.session_extra import SessionExtra
    from app.service import depends

    monkeypatch.setattr(
        depends,
        "get_session_service",
        lambda: SimpleNamespace(effective_terminal_mode=lambda _id: "request_approval"),
    )
    use_platform(platform_id)
    rc = SimpleNamespace(
        session=SimpleNamespace(id=3, extra=SessionExtra()),
        workspace=SimpleNamespace(root_path="/workspace"),
    )
    with execution_scope(rc, SimpleNamespace(latest_notice=lambda _kind: None)):
        notice = module._terminal_permissions()
    assert notice is not None
    assert ("private loopback" in notice.content) is private_loopback


@pytest.mark.parametrize(
    ("outcomes", "statuses", "probes"),
    [
        # 拉起超时、worker 自己没跑起来（退出 1）都不缓存，下次要结论再探；确定结论之后不再探。
        ([subprocess.TimeoutExpired("worker", 15), 0, 0], ["inconclusive", "supported", "supported"], 2),
        ([1, 0], ["inconclusive", "supported"], 2),
        ([3, 0], ["unsupported", "unsupported"], 1),
    ],
)
def test_only_definite_sandbox_verdicts_are_kept(monkeypatch, outcomes, statuses, probes):
    """一次冷启动超时或偶发失败不能在整个进程里把沙箱当成不支持（那会让新会话默认完全访问权限）。"""
    from app.tools.terminal_runtime.permissions import sandbox_capability

    calls: list[object] = []

    def run(*_args, **_kwargs):
        outcome = outcomes[len(calls)]
        calls.append(outcome)
        if isinstance(outcome, BaseException):
            raise outcome
        return SimpleNamespace(returncode=outcome, stderr=b"why")

    monkeypatch.setenv("CODING_AGENT_TERMINAL_WORKER", "/fake/worker")
    monkeypatch.setattr(sandbox_capability.subprocess, "run", run)
    sandbox = WorkerSandbox()
    assert [sandbox.settle().status for _ in statuses] == statuses
    assert len(calls) == probes


def test_concurrent_callers_share_one_probe(monkeypatch):
    """同一时刻只跑一个探测：启动时的后台探测、配置页与命令准入一起要结论，不各起一个子进程。"""
    from app.tools.terminal_runtime.permissions import sandbox_capability

    release = threading.Event()
    calls: list[int] = []

    def run(*_args, **_kwargs):
        calls.append(1)
        release.wait(5)
        return SimpleNamespace(returncode=0, stderr=b"")

    monkeypatch.setenv("CODING_AGENT_TERMINAL_WORKER", "/fake/worker")
    monkeypatch.setattr(sandbox_capability.subprocess, "run", run)
    sandbox = WorkerSandbox()
    assert sandbox.peek() is None
    with ThreadPoolExecutor(max_workers=3) as pool:
        results = [pool.submit(sandbox.settle) for _ in range(3)]
        time.sleep(0.2)
        release.set()
        assert {each.result(5).status for each in results} == {"supported"}
    assert calls == [1]
    assert sandbox.peek() == SandboxCapability(status="supported")


@requires_terminal_worker
def test_a_probe_that_cannot_run_is_not_taken_as_unsupported(monkeypatch):
    """真实 worker：临时目录不可用时探测没跑起来，报「没结论」；环境恢复后重探得到支持。"""
    import os

    from app.tools.terminal_runtime.permissions import sandbox_capability

    monkeypatch.setenv("CODING_AGENT_TERMINAL_WORKER", str(terminal_worker_path()))
    broken = dict(os.environ, TMPDIR="/nonexistent-cosir-probe-dir")
    monkeypatch.setattr(sandbox_capability, "user_command_environment", lambda: broken)
    sandbox = WorkerSandbox()
    assert sandbox.settle().status == "inconclusive"
    assert sandbox.peek() is None
    monkeypatch.setattr(sandbox_capability, "user_command_environment", lambda: dict(os.environ))
    expected = "unsupported" if HostPlatform.native().windows else "supported"
    assert sandbox.settle().status == expected


@pytest.mark.parametrize("refusal", ["broken_grants", "unsupported", "inconclusive"])
def test_admission_refusals_start_nothing_and_say_why(terminal, monkeypatch, refusal):
    """准入不成立时当场返回工具错误（状态提示「终端权限」），命令不启动、也不出审批卡。"""
    *_, context, calls = terminal
    if refusal == "broken_grants":
        def broken():
            raise ValueError("terminal sandbox grants file is invalid")

        monkeypatch.setattr(module, "grants_for_command", broken)
        expected = "grants file is invalid"
    else:
        verdict = SandboxCapability(status=refusal, reason="seatbelt missing")
        monkeypatch.setattr(module, "worker_sandbox", SimpleNamespace(settle=lambda: verdict))
        expected = "本机不支持终端沙箱：seatbelt missing" if refusal == "unsupported" else "暂时无法确认"
    result = ExecuteTerminalTool().execute(
        command="echo hi", escalation="in_sandbox", execution_context=context
    )
    assert result.status == "error"
    assert expected in result.content
    assert result.status == "error"
    assert calls == [] and terminal_approvals.views(1) == []
