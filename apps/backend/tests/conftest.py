"""跨测试文件的共享夹具：隔离后端全局状态（日志、主库、进程级单例）。

两类夹具：

- ``restore_backend_logging_state``（autouse）：保证同进程内日志的全局开关在用例之间不互相污染。
- ``isolated_storage`` / ``initialized_process_singletons``：按需装配「真实主库」与「进程级单例
  （agent profile 目录、工具系统）」，供需要触碰服务层 / 会话运行时的用例显式请求。

后两者刻意不做 autouse：不少用例断言「未初始化时的行为」（如 ``init_storage`` 的路径切换语义），
自动初始化会把那类契约测掉。
"""

from __future__ import annotations

import logging
import traceback
from collections.abc import Callable, Iterator
from pathlib import Path
from types import SimpleNamespace

import pytest
from sqlalchemy.orm import sessionmaker

from app.assistant_transport.service.conversation_state_service import (
    ConversationStateService,
)
from app.common.config import configuration
from app.common.config.configuration import build_agent_registry
from app.common.path import shared_skills
from app.common.path import system_cosir as paths
from app.core.agents import agent_profile_source
from app.core.context.context_store import ContextStore
from app.core.tool.execute.tool_executor import ToolExecutor
from app.core.tool.tool_registry import ToolRegistry
from app.service.configuration import extension_scope
from app.service.configuration.instructions import main_agent_prompt_service
from app.service.configuration.mcp import machine_state as mcp_machine_state
from app.service.configuration.skills import skill_root
from app.service.conversation.session_context_service import (
    SessionContextService,
)
from app.service.depends import close_service_dependencies
from app.service.model_config import model_config_service
from app.session_runtime.session_runtime_space_registry import session_runtime_spaces
from app.storage.crud.run_crud import RunCrud
from app.storage.crud.session_context_crud import SessionContextCrud
from app.storage.crud.session_crud import SessionCrud
from app.storage.crud.workspace_crud import WorkspaceCrud
from app.storage.engine_cache import create_sqlite_engine
from app.storage.store_engines import init_storage, initialize_app_schema
from app.tools.tool_registration import build_tool_registry
from tests.http_test_support import TEST_CAPABILITY
from tests.terminal_test_support import terminal_worker_path

# 事件循环 IO 守卫：记录 app 协程在循环线程上的 SQL / 文件 IO 与事件交出（见模块 docstring）。
pytest_plugins = [
    "tests.event_loop_io_guard",
    "tests.event_loop_quiescence",
    # 切换宿主平台的夹具 ``use_platform``（见 ``tests/platform_marks``）。
    "tests.platform_marks",
]

# 会被 ``configure_logging`` 改写 ``propagate`` / ``level`` 的后端 logger。
_BACKEND_LOGGERS = ("coding_agent.backend", "uvicorn.error")

# 单个 logger 需要复原的全局开关：``level`` / ``propagate`` / ``disabled``。
_LoggerState = tuple[int, bool, bool]


def _snapshot() -> tuple[dict[str, _LoggerState], int]:
    """快照后端 logger 的全局开关与全局禁用阈值。

    参数:
        无。

    返回:
        ``({logger_name: (level, propagate, disabled)}, manager.disable)``。``manager.disable``
        是 ``logging.disable()`` 写入的全局阈值，非 0 时会让低于该级别的记录被整体丢弃。

    异常:
        无。

    副作用:
        无（只读取全局配置）。
    """

    states: dict[str, _LoggerState] = {}
    for name in _BACKEND_LOGGERS:
        logger = logging.getLogger(name)
        states[name] = (logger.level, logger.propagate, logger.disabled)
    return states, logging.root.manager.disable


def _restore(snapshot: tuple[dict[str, _LoggerState], int]) -> None:
    """把后端 logger 的全局开关与全局禁用阈值复原到快照值。

    参数:
        snapshot: :func:`_snapshot` 产出的快照。

    返回:
        无。

    异常:
        无。

    副作用:
        改写 :data:`_BACKEND_LOGGERS` 中每个 logger 的 ``level`` / ``propagate`` / ``disabled``，
        并复原 ``logging.disable()`` 的全局阈值；不增删 handler，也不改动 ``Logger.manager``。
    """

    states, root_disable = snapshot
    for name, (level, propagate, disabled) in states.items():
        logger = logging.getLogger(name)
        logger.setLevel(level)
        logger.propagate = propagate
        logger.disabled = disabled
    logging.disable(root_disable)


@pytest.fixture(autouse=True)
def local_control_identity(monkeypatch: pytest.MonkeyPatch) -> None:
    """API 测试显式模拟可信桌面客户端，不在产品中开放跳过身份校验的开关。"""
    monkeypatch.setenv("CODING_AGENT_API_TOKEN", TEST_CAPABILITY)


@pytest.fixture(autouse=True)
def terminal_worker_env(monkeypatch: pytest.MonkeyPatch) -> None:
    """命令进程只由 worker 启动：真跑命令的用例都要找得到它，缺省指向本仓构建产物。

    只设路径、不保证存在；依赖它的用例用 ``requires_terminal_worker`` 在没构建时跳过。
    """

    monkeypatch.setenv("CODING_AGENT_TERMINAL_WORKER", str(terminal_worker_path()))


@pytest.fixture(autouse=True)
def restore_backend_logging_state() -> Iterator[None]:
    """在每个用例前后复原日志的全局配置，消除跨文件的日志捕获污染。

    背景：``configure_logging`` 会把 ``coding_agent.backend.propagate`` 置为 ``False``，而
    ``shutdown_logging`` 只移除自己安装的 handler、不复原该开关；用例若再碰上
    ``logger.disabled`` 或 ``logging.disable()``，同进程内后续所有依赖日志记录的 ``caplog``
    断言都会静默抓不到记录，表现为「事件没写」的假失败（与业务行为无关）。

    参数:
        无（pytest 自动注入）。

    返回:
        供 pytest 使用的 ``None`` 迭代器（夹具上下文）。

    异常:
        无。

    副作用:
        用例结束后把 :data:`_BACKEND_LOGGERS` 的 ``level`` / ``propagate`` / ``disabled`` 与
        ``logging.disable()`` 阈值复原为用例开始前的值；不影响用例内部的日志行为（用例内自己
        改的开关在**同一用例内**仍然生效），也不触碰业务代码。
    """

    snapshot = _snapshot()
    try:
        yield
    finally:
        _restore(snapshot)


@pytest.fixture
def skip_request_reconcile(monkeypatch: pytest.MonkeyPatch) -> None:
    """prepare_input 节点单测用替身上下文（没有工具名、配置基准与读取证据）：显式关掉每次请求前的
    配置对账与读过的文件对账。

    对账本身由 ``test_configuration_notice.py``、``test_read_change_notice.py`` 与 ``test_mcp_oauth.py``（MCP 登录）
    覆盖；走真实上下文的用例不用它。
    """

    from app.core.workflow.notices import request_notices

    monkeypatch.setattr(request_notices, "_configuration_changed", lambda: None)
    monkeypatch.setattr(request_notices, "_read_files_changed", lambda: None)
    monkeypatch.setattr(request_notices, "_terminal_permissions", lambda: None)
    monkeypatch.setattr(request_notices, "_mcp_signed_in", lambda: None)


@pytest.fixture(autouse=True)
def reset_runtime_singletons() -> Iterator[None]:
    """复原 ``runtime_stub`` 为节点测试装上的进程级单例补丁，避免泄漏到后续用例。"""

    from tests.runtime_context_stub import SINGLETONS

    try:
        yield
    finally:
        SINGLETONS.undo()


@pytest.fixture
def monkeypatch(reset_runtime_singletons: None) -> Iterator[pytest.MonkeyPatch]:
    """固定撤销顺序：先撤用例自己的补丁，再撤 ``SINGLETONS``。

    同一属性上两层补丁若反序撤销，外层保存的是替身，真实单例就回不来了，后续用例会读到
    已失效的替身（表现为只在全量顺序下失败）。
    """

    with pytest.MonkeyPatch.context() as patch:
        yield patch


@pytest.fixture(autouse=True)
def fail_on_swallowed_projection_errors(request: pytest.FixtureRequest) -> Iterator[None]:
    """sink 端口在生产里吞掉消费失败（见 ``core.events.event_sink``）；测试里投影违约仍要让用例失败。

    有意注入消费失败的用例标 ``event_sink_failure_expected``。
    """

    failures: list[logging.LogRecord] = []

    class _Collector(logging.Handler):
        def emit(self, record: logging.LogRecord) -> None:
            if record.getMessage() == "event_sink_failed":
                failures.append(record)

    collector = _Collector(level=logging.ERROR)
    logger = logging.getLogger("coding_agent.backend")
    logger.addHandler(collector)
    try:
        yield
    finally:
        logger.removeHandler(collector)
    if failures and request.node.get_closest_marker("event_sink_failure_expected") is None:
        first = failures[0]
        detail = "".join(traceback.format_exception(*first.exc_info)) if first.exc_info else ""
        pytest.fail(f"事件消费失败被 sink 端口吞掉了 {len(failures)} 次（投影违约？）：\n{detail}")


@pytest.fixture(autouse=True)
def reopen_background_registry() -> Iterator[None]:
    """lifespan 关闭会关闭进程级后台结果登记表（此后不再投递）；同进程后续用例需重新开放。"""

    from app.core.events.event_sink import set_event_sink
    from app.core.tool.background_commands import set_background_commands
    from app.core.tool.external_tools import set_external_tools
    from app.core.tool.file_change_notices import set_file_change_notices
    from app.service import depends
    from app.tools.file_system.read_changes import read_changes
    from app.tools.mcp.mcp_tools import MCPExternalTools
    from app.tools.tool_handler.terminal.command_results import command_results

    # 先关再开：清掉上一个用例残留的活条目（同一 session_id 会被反复使用）。
    command_results.close()
    command_results.open()
    # 不经 lifespan 的用例也会走到 core 的后台命令端口（静止判定、wait_messages、收回）。
    set_background_commands(command_results)
    set_file_change_notices(read_changes)
    # 系统提示词的延迟工具目录与准入门禁都经这个端口；配置目录已隔离到用例临时目录，目录为空。
    set_external_tools(MCPExternalTools())
    # 不经 lifespan 的用例同样经事件出口交出事件：每次按名取投影器，用例替换
    # ``depends.get_conversation_event_projector`` 即可换掉消费方。
    set_event_sink(lambda event: depends.get_conversation_event_projector().process(event))
    # lifespan 会注入看板监听方；同进程后续用例的 snapshot 不能被前一个用例的监听方改写。
    command_results.set_listener(None)
    yield


@pytest.fixture(autouse=True)
def isolate_system_cosir_dir(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> Iterator[None]:
    """把系统数据根整体指到用例临时目录（``tmp_path / "data"``，系统 ``.cosir`` 即 ``tmp_path / "data" / ".cosir"``）。

    为什么需要：``isolated_storage`` 只换了主库与日志，系统 ``.cosir`` 仍是开发者本机的；没有逐个打补丁的
    服务（系统 ``.env``、全局 AGENTS.md、会话临时目录）会直接写进本机 ``~/.cosir``。

    为什么经环境变量而不只是 ``paths.override``：保存环境配置会 ``Settings.load``，它经 ``paths.reset`` 按
    进程环境重算全部路径，只靠覆盖的话写完 ``.env`` 之后的读写就回到本机目录了。
    """

    monkeypatch.setenv("CODING_AGENT_DATA_DIR", str(tmp_path / "data"))
    paths.reset()
    try:
        yield
    finally:
        monkeypatch.undo()
        paths.reset()


@pytest.fixture(autouse=True)
def isolate_scope_config_dirs(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    """把系统作用域的配置文件目录隔离到用例临时目录。

    为什么需要：Agent profile 注册表按作用域**懒装载**，任何一次读取都会去访问该作用域的配置
    目录。若系统作用域仍指向开发者本机的 ``~/.cosir/agents``，用例结果会随本机已放置的自定义
    配置漂移（典型失败形态是「索引里多出别人的 profile」）。workspace 作用域天然落在用例自己的
    临时 workspace 下，无需隔离。

    参数:
        tmp_path: pytest 提供的用例级临时目录。
        monkeypatch: pytest 提供的补丁器，用例结束后自动复原。

    返回:
        无（夹具上下文）。

    异常:
        无。

    副作用:
        改写 Agent 配置来源模块内 ``system_agent_config_dir`` 的引用，以及 Skill / MCP 作用域、
        系统级 Skill 目录所在的用户主目录、测试记录与模型配置服务里的系统级路径函数；不触碰真实的
        路径模块，也不创建目录。需要验证真实目录推导的用例可再自行覆盖。
    """

    system_agents = tmp_path / "system-agents"
    # Agent 侧的装载、配置中心写入与目录 provisioning 都经 ``agent_profile_source`` 取值，覆盖这一处
    # 用例内的读、写与 provisioning 就指向同一目录，且不触碰开发者本机的 ``~/.cosir``。
    monkeypatch.setattr(agent_profile_source, "system_agent_config_dir", lambda: system_agents)
    # Skill / MCP 的系统级目录与本机测试记录同样隔离：两者每次调用都现读文件，不隔离就会读到
    # 开发者本机 ``~/.cosir`` 里装的 Skill 与 MCP 服务。用例往 ``tmp_path / "system-cosir"`` 下写即可。
    system_cosir_root = tmp_path / "system-cosir"
    monkeypatch.setattr(extension_scope, "system_cosir_dir", lambda: system_cosir_root)
    monkeypatch.setattr(
        extension_scope,
        "system_skills_config_file",
        lambda: system_cosir_root / "config" / "skills.json",
    )
    monkeypatch.setattr(
        extension_scope,
        "system_mcp_servers_file",
        lambda: system_cosir_root / "config" / "mcp_servers.json",
    )
    # cosir 专属 Skill 目录随系统 ``.cosir`` 隔离到 ``tmp_path / "system-cosir" / "skills"``；共享目录在
    # 用户主目录的 ``.agents/skills``、不随数据根走，主目录指到 ``tmp_path / "home"``。
    monkeypatch.setattr(skill_root, "system_cosir_skills_dir", lambda: system_cosir_root / "skills")
    monkeypatch.setattr(shared_skills, "user_home_dir", lambda: tmp_path / "home")
    # 随应用发布的内置 Skill 不进普通用例的 Skill 列表；测内置 Skill 的用例自己把它指回真实目录。
    monkeypatch.setattr(skill_root, "BUILTIN_SKILLS_DIR", tmp_path / "builtin-skills")
    monkeypatch.setattr(mcp_machine_state, "system_cosir_dir", lambda: system_cosir_root)
    monkeypatch.setattr(
        mcp_machine_state,
        "system_mcp_machine_state_file",
        lambda: system_cosir_root / "config" / "mcp_machine_state.json",
    )
    # 主 Agent 提示词同理：注册表读系统作用域时现读它（并按签名判断是否重读）。
    main_prompt = system_cosir_root / "main_agent_system_prompt.md"
    monkeypatch.setattr(main_agent_prompt_service, "system_cosir_dir", lambda: system_cosir_root)
    monkeypatch.setattr(
        main_agent_prompt_service, "system_main_agent_prompt_file", lambda: main_prompt
    )
    monkeypatch.setattr(agent_profile_source, "system_main_agent_prompt_file", lambda: main_prompt)
    # 模型配置文件同理：每次现读，且测试会写它。
    monkeypatch.setattr(model_config_service, "system_cosir_dir", lambda: system_cosir_root)
    monkeypatch.setattr(
        model_config_service,
        "system_model_config_file",
        lambda: system_cosir_root / "config" / "models.json",
    )


@pytest.fixture
def isolated_storage(tmp_path: Path) -> Iterator[None]:
    """为用例装配隔离的主库与日志路径。

    为什么需要它：会话运行时空间、service 与 CRUD 现在都在构造时取真实 db 工厂
    （``SessionRuntimeSpace.__post_init__`` 会读当前 session），因此触碰服务层的用例必须先初始化主库；
    若指向真实用户目录，用例之间会互相污染，也会写脏开发者的本地数据。

    参数:
        tmp_path: pytest 提供的用例级临时目录。

    返回:
        无（夹具上下文）。

    异常:
        无。

    副作用:
        关闭既有依赖与会话空间 → 把 ``paths`` 指向用例临时目录 → ``init_storage()`` 建库；
        退出时关闭会话空间与依赖并复原 ``paths``（不删除临时目录，交给 pytest 清理）。
    """

    close_service_dependencies()
    session_runtime_spaces.close()
    db_dir = tmp_path / "storage"
    db_dir.mkdir()
    paths.override(
        DATABASE_FILE=db_dir / "app.sqlite3",
        LOG_DIR=db_dir / "logs",
    )
    init_storage()
    try:
        yield
    finally:
        session_runtime_spaces.close()
        close_service_dependencies()
        paths.reset()


@pytest.fixture
def install_process_singletons(monkeypatch: pytest.MonkeyPatch) -> Callable[[], None]:
    """返回「装配进程级单例（agent 目录 + 工具系统）」的安装函数。

    为什么做成安装函数而不是夹具：工具注册表的装配期会构造 ``delegate_task``，它依赖已初始化的
    存储单例，因此安装必须**晚于** ``init_storage()``；夹具的参数化依赖无法表达这种顺序，只能由
    调用方在初始化主库之后显式调用本函数。

    用法：``def storage(tmp_path, install_process_singletons):`` 内先 ``init_storage()``，
    再调用 ``install_process_singletons()``。

    参数:
        monkeypatch: pytest 提供的补丁器；用它改写模块级单例，用例结束后自动复原。

    返回:
        无参安装函数；重复调用会重新构建并覆盖前一次的单例。

    异常:
        RuntimeError: 工具系统装配期依赖的主库尚未初始化（调用顺序错误）。
        AgentProfileConfigError: 内置 agent 定义或 prompt 配置非法（装配层契约错误）。

    副作用:
        把 ``configuration._AGENT_REGISTRY`` / ``_TOOL_REGISTRY`` / ``_TOOL_EXECUTOR`` /
        ``depends._RUNTIME`` 替换为新建实例。
    """

    def install() -> None:
        monkeypatch.setattr(configuration, "_AGENT_REGISTRY", build_agent_registry())
        tool_registry = build_tool_registry()
        monkeypatch.setattr(configuration, "_TOOL_REGISTRY", tool_registry)
        monkeypatch.setattr(configuration, "_TOOL_EXECUTOR", ToolExecutor(registry=tool_registry))

    return install


@pytest.fixture
def backend_env(
    isolated_storage: None, install_process_singletons: Callable[[], None]
) -> Iterator[None]:
    """标准后端测试环境：隔离主库 + 进程级单例（agent 目录 / 工具系统）。

    供整份测试文件需要「真实服务层」的用例用模块级
    ``pytestmark = pytest.mark.usefixtures("backend_env")`` 统一请求；单个用例需要时也可以直接
    作为参数请求。装配顺序由 ``isolated_storage`` 依赖保证：主库先就绪，再构建依赖它的工具系统。

    参数:
        isolated_storage: 隔离主库夹具（先执行）。
        install_process_singletons: 单例安装函数（见其 docstring 的顺序约束）。

    返回:
        无（夹具上下文）。

    异常:
        RuntimeError: 工具系统装配期依赖未就绪。

    副作用:
        初始化隔离主库并安装进程级单例；退出时由两个依赖夹具各自复原。
    """

    install_process_singletons()
    yield


def _bind(crud_type: type[object], factory: sessionmaker) -> object:
    """Bind a real CRUD implementation to the acceptance fixture's SQLite factory."""

    crud = crud_type.__new__(crud_type)
    crud._db_factory = factory  # type: ignore[attr-defined]
    return crud


@pytest.fixture
def empty_tool_registry() -> Iterator[None]:
    """快照重建要从注册表读工具呈现；不关心工具行为的用例用空注册表，结束后复原进程单例。"""
    previous = configuration._TOOL_REGISTRY, configuration._TOOL_EXECUTOR
    configuration.set_tool_registry(ToolRegistry())
    yield
    configuration._TOOL_REGISTRY, configuration._TOOL_EXECUTOR = previous


@pytest.fixture
def canonical_store(tmp_path: Path, monkeypatch):
    """用同一个临时 SQLite 库装配 CRUD、消息队列和快照服务。

    夹具创建工作区与 Session，不预置 Run 或上下文记录。
    """

    engine = create_sqlite_engine(tmp_path / "storage" / "app.sqlite3")
    initialize_app_schema(engine)
    factory = sessionmaker(bind=engine, autoflush=False, expire_on_commit=False)
    monkeypatch.setattr(
        "app.core.workflow.message_queue.session_message_queue.main_db_factory", lambda: factory
    )
    workspaces = _bind(WorkspaceCrud, factory)
    sessions = _bind(SessionCrud, factory)
    runs = _bind(RunCrud, factory)
    contexts = _bind(SessionContextCrud, factory)
    context_store = ContextStore.__new__(ContextStore)
    context_store._crud = contexts
    context_service = SessionContextService.__new__(SessionContextService)
    context_service._crud = contexts
    context_service._store = context_store
    workspace = workspaces.create("acceptance", str(tmp_path))
    session = sessions.create(workspace.id, "canonical run")
    session_runtime_spaces.close()
    # 快照服务通过 depends 取这三个 CRUD，必须读到用例写入的同一份数据。
    monkeypatch.setattr("app.service.depends.get_session_crud", lambda: sessions)
    monkeypatch.setattr("app.service.depends.get_run_crud", lambda: runs)
    monkeypatch.setattr("app.service.depends.get_session_context_crud", lambda: contexts)
    monkeypatch.setattr(
        "app.session_runtime.session_runtime_space.get_session_service",
        lambda: SimpleNamespace(get_session=sessions.get),
    )
    monkeypatch.setattr(
        "app.session_runtime.session_runtime_space.get_workspace_service",
        lambda: SimpleNamespace(get_workspace=workspaces.get),
    )
    state = ConversationStateService()
    session_runtime_spaces.close()
    store = SimpleNamespace(
        engine=engine,
        factory=factory,
        workspaces=workspaces,
        sessions=sessions,
        runs=runs,
        contexts=contexts,
        context=context_store,
        context_service=context_service,
        state=state,
        workspace=workspace,
        session=session,
    )
    try:
        yield store
    finally:
        session_runtime_spaces.close()
        session_runtime_spaces.close()
        engine.dispose()
