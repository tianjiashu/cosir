"""后端应用生命周期编排。

本模块是后端进程启动与关闭阶段的唯一编排点：FastAPI ``lifespan``、启动步骤顺序、
关闭时的资源释放顺序，以及 ``ready`` / ``failed`` / ``stopped`` 启动状态上报都
收口在这里。应用装配（FastAPI 实例、CORS、请求日志中间件、域路由注册）留在
``app.app``。

职责边界：

- 负责：日志管线安装（失败窗口先建最小管线，配置加载后按最终数据根重建）、``Settings``
  加载、服务依赖初始化、重启恢复（编排见 ``RecoverService``）、工具系统装配、
  启动状态标记、系统级 ``.cosir`` 目录创建。
- 不负责：HTTP 路由、中间件安装、FastAPI 实例的创建与导出。

本模块在 ``app.app`` 导入期被加载，因此这里的顶层 import 都发生在应用装配阶段；
新增依赖前须确认它不会反向导入 ``app.app``，否则会形成循环导入。
"""

import asyncio
import traceback
from collections.abc import AsyncIterator
from contextlib import asynccontextmanager

from fastapi import FastAPI

from app.api.middleware.local_identity import warn_if_capability_missing
from app.bootstate import (
    boot_state_file_from_env,
    write_bootstate,
)
from app.common.config.configuration import (
    build_agent_registry,
    set_agent_registry,
    set_tool_registry,
)
from app.common.config.constant import Constant
from app.common.config.logging.configuration import configure_logging, shutdown_logging
from app.common.config.logging.logger import log
from app.common.config.settings import Settings
from app.common.json_utils import JsonFileError, read_json_object
from app.common.path import system_cosir as paths
from app.common.path.system_cosir import (
    system_cosir_dir,
    system_instruction_file,
    system_main_agent_prompt_file,
)
from app.core.agents.agent_profile_config import ensure_system_agent_config_dir
from app.core.events.event_sink import set_event_sink
from app.core.llm_provider.model_factory import warm_up_chat_models
from app.core.tool.background_commands import set_background_commands
from app.core.tool.external_tools import set_external_tools
from app.core.tool.file_change_notices import set_file_change_notices
from app.core.tool.terminal_approval.terminal_approval_registry import terminal_approvals
from app.service.configuration import file_store
from app.service.depends import (
    close_service_dependencies,
    get_conversation_event_projector,
    get_conversation_state_service,
    get_host_link,
    get_recover_service,
    get_session_feed,
    initialize_service_dependencies,
)
from app.session_runtime.session_runtime_space_registry import session_runtime_spaces
from app.tools.client_tools.browser.runtime.tab_reclaim import schedule_tab_reclaim
from app.tools.file_system.read_changes import read_changes
from app.tools.mcp.mcp_tools import MCPExternalTools
from app.tools.terminal_runtime.permissions.sandbox_capability import worker_sandbox
from app.tools.tool_handler.terminal.command_results import command_results
from app.tools.tool_registration import build_tool_registry


def _on_background_changed(session_id: int) -> None:
    """后台结果登记表的监听方：把看板与前台等待整表重投影进 Transport snapshot；上级的看板挂着这个会话的
    命令作子项，沿派生方链一并刷新。"""
    get_conversation_state_service().refresh_background_results(session_id)
    get_conversation_state_service().refresh_ancestor_boards(session_id)


def _on_terminal_approval_changed(session_id: int) -> None:
    """终端批准登记表的监听方（``session_id`` 是显示会话）：重投影批准卡片，并让「等你操作」跟上。"""
    get_conversation_state_service().refresh_terminal_approvals(session_id)
    get_session_feed().publish_status(session_id)


@asynccontextmanager
async def lifespan(_app: FastAPI) -> AsyncIterator[None]:
    """包装生命周期：把启动异常写入启动状态，并保证日志管线一定被卸载。

    参数:
        _app: FastAPI 应用实例，仅用于满足 lifespan 协议。

    生成:
        应用运行期间的控制权。

    异常:
        无自身异常；``_lifespan_impl`` 抛出的启动异常在写入 ``failed`` 启动状态、清理已
        初始化资源后原样向上抛出。

    副作用:
        启动失败时写入 ``failed`` 启动状态并释放已初始化的资源；无论正常关闭还是启动失败都会
        卸载日志管线（与 ``_lifespan_impl`` 正常关闭路径合计调用两次 ``shutdown_logging``，
        属拆分后的既有语义：启动失败可能到不了 ``_lifespan_impl`` 自己的关闭块）。
    """
    try:
        async with _lifespan_impl(_app):
            yield
    except BaseException as exc:
        await asyncio.to_thread(_mark_boot_failed, exc)
        await _cleanup_startup_failure()
        raise
    finally:
        # 启动失败可能发生在 _lifespan_impl 进入正常关闭块之前，此时它自己的 finally 不会执行；
        # 这里再兜一次，确保那时已创建的文件 / 队列 handler 也被关闭。
        await asyncio.to_thread(shutdown_logging)


async def _cleanup_startup_failure() -> None:
    """释放启动失败前可能已经初始化的资源。

    启动阶段不经 ``yield`` 之后的正常 ``finally`` 块收尾：工具装配中途失败时，
    actor、terminal worker 与 service 缓存都不会被关闭。终端服务随
    ``close_service_dependencies`` 关闭（只关已构造的单例，不顺手构造）。清理为尽力而为，
    每项失败只记 ``error`` 日志，不覆盖原始启动异常。
    """

    try:
        # 启动中途失败时可能已有 actor 被拉起，先停下它们。
        await session_runtime_spaces.aclose()
    except BaseException as exc:
        log.exception(
            "lifespan_startup_actor_cleanup_failed",
            extra={
                "msg": "startup failure 后 actor cleanup 失败",
                "data": {"error_type": type(exc).__name__, "error": str(exc)[:500]},
            },
        )

    try:
        await asyncio.to_thread(close_service_dependencies)
    except BaseException as exc:
        log.exception(
            "lifespan_startup_dependency_cleanup_failed",
            extra={
                "msg": "startup failure 后 service dependency/storage cleanup 失败",
                "data": {"error_type": type(exc).__name__, "error": str(exc)[:500]},
            },
        )


@asynccontextmanager
async def _lifespan_impl(_app: FastAPI) -> AsyncIterator[None]:
    """管理 FastAPI 应用生命周期并在关闭时释放运行时资源。

    参数:
        _app: FastAPI 应用实例，仅用于满足 lifespan 协议。

    生成:
        应用运行期间的控制权。

    异常:
        启动阶段异常（``Settings.load``、依赖初始化、运行时与工具装配失败等）向上抛出，由
        ``lifespan`` 包装层记入 ``failed`` 启动状态；关闭阶段的单个步骤失败自行记录日志。

    副作用:
        按启动顺序安装日志管线、加载配置、初始化服务依赖、创建系统级 ``.cosir`` 目录、
        构建 Agent 注册表（补齐缺失的内置子 Agent 配置文件；主 Agent 与子 Agent 由注册表读取作用域时
        从配置文件生成，按文件签名重读）、装配工具系统，再收敛遗留 Run，并在就绪后写入 ``ready`` 启动状态、
        在后台线程预热模型 SDK；关闭时
        关闭 Run 执行与终端会话、flush 观测数据、关闭服务依赖，最后写入 ``stopped``
        启动状态并卸载日志管线。日志管线共安装两次：先按当前 ``paths.LOG_DIR`` 建立最小
        管线，覆盖配置加载与依赖初始化的失败窗口；``Settings.load()`` 触发 ``paths.reset()``
        对齐最终数据根后再重建一次。
    """

    # 在服务器进程内（无论 uvicorn 以 fork 还是 spawn 拉起子进程）尽早配置日志。
    # reload 模式下子进程只执行 lifespan、不会执行 __main__.py；先按当前 paths.LOG_DIR 建立
    # 文件管线，确保 Settings.load 或依赖初始化失败也有固定 JSONL 现场。
    configure_logging(log_dir=paths.LOG_DIR)
    Settings.load()
    initialize_service_dependencies()
    # 重建一次管线：Settings.load() 已把 .env 载入进程环境并调用 paths.reset()，此刻
    # paths.LOG_DIR 才是最终数据根（CODING_AGENT_DATA_DIR）下的日志目录。轮转参数与函数默认值
    # 同源（Constant.Logging，不经环境覆盖），这里显式传入只为固定意图。
    configure_logging(
        log_dir=paths.LOG_DIR,
        max_bytes=Constant.Logging.MAX_BYTES,
        backup_count=Constant.Logging.BACKUP_COUNT,
    )
    # 身份缺失时每个领域接口都会 403；在这里留一条 WARNING，避免「界面全崩、后端日志干净」。
    warn_if_capability_missing()
    _ensure_system_cosir_dir()
    # 确保系统级 Agent 配置目录存在，作为用户手工放置自定义配置的固定位置。配置内容不在此处装载：
    # registry 读取作用域时按文件签名重读，运行期新建的 workspace、手动改动的配置都无需重启。
    ensure_system_agent_config_dir()
    agent_registry = build_agent_registry()
    set_agent_registry(agent_registry)
    set_tool_registry(build_tool_registry())
    # 沙箱能力是机器级事实：现在就在后台探，用户打开会话或配置页时通常已有结论（见 ``WorkerSandbox``）。
    worker_sandbox.start()

    # 先接好运行时（事件循环、后台结果登记表与看板监听），再做重启恢复：恢复会物化 space、拉起
    # actor 并投递重启结论。恢复要消费已装配的工具系统，且须在后端 ready 前完成；步骤顺序见
    # ``RecoverService.recover_after_restart``。
    session_runtime_spaces.bind_loop(asyncio.get_running_loop())
    command_results.open()
    # core 经端口问后台命令（静止判定、wait_messages、收回）；core 不导入工具层。
    set_background_commands(command_results)
    # core 经端口问读过的文件有没有变化；文件系统归工具层。
    set_file_change_notices(read_changes)
    # core 经端口问延迟工具的目录与执行；目前唯一的来源是 MCP。
    set_external_tools(MCPExternalTools())
    # core 交出的执行事件由 Transport 投影；core 不导入 ``assistant_transport``。
    set_event_sink(get_conversation_event_projector().process)
    # 登记表变化：把看板与前台等待整表重投影进 Transport snapshot（通知线程、锁外）。
    command_results.set_listener(_on_background_changed)
    terminal_approvals.set_listener(_on_terminal_approval_changed)
    get_recover_service().recover_after_restart()
    # 宿主随后端 ready 连上链路；每次连上对账一次，补回收丢了删除通知的 Session 的浏览器标签。
    get_host_link().set_on_connected(schedule_tab_reclaim)

    await asyncio.to_thread(_mark_boot_ready)
    # ready 之后才预热模型 SDK：不推迟就绪，免得首个 Run 在事件循环上付一次性初始化（见 warm_up_chat_models）。
    # 失败在函数内记录；关闭时等它收尾（通常早已结束），不留悬空任务。
    sdk_warm_up = asyncio.create_task(asyncio.to_thread(warm_up_chat_models))
    try:
        yield
    finally:
        try:
            await sdk_warm_up
            # 先禁止后台结果投递（撤销全部条目、等在途投递写完）：之后关闭终端会把会话结束为
            # closed、唤醒等待线程与交接，它们不得在关闭期间写 session_messages。再停下全部 actor
            # （取消执行，不调度后续 Run），最后关闭服务依赖（终端服务随之关闭）。
            terminal_approvals.close()
            terminal_approvals.set_listener(None)
            await asyncio.to_thread(command_results.close)
            command_results.set_listener(None)
            get_host_link().set_on_connected(None)
            await session_runtime_spaces.aclose()
            await asyncio.to_thread(close_service_dependencies)
            # 模型 HTTP 连接由模型客户端管理，无需进程级显式释放。
            await asyncio.to_thread(_mark_boot_stopped)
        finally:
            await asyncio.to_thread(shutdown_logging)


def _mark_boot_ready() -> None:
    """在应用装配成功后写入 ``ready`` 启动状态。

    仅在启用了启动状态文件（环境变量 ``CODING_AGENT_BOOT_STATE_FILE``）时生效，
    标记导入与运行时构建已通过，桌面端 supervisor 可据此提前结束等待。

    参数:
        无。

    返回:
        无。

    异常:
        无。

    副作用:
        可能原子写入启动状态文件。
    """
    boot_state_file = boot_state_file_from_env()
    if boot_state_file is not None:
        write_bootstate(boot_state_file, Constant.Boot.READY, step="app_ready")


def _mark_boot_failed(exc: Exception) -> None:
    """在应用生命周期进入 yield 前失败时写入结构化启动错误。

    参数:
        exc: 导致启动失败的异常，用于提取类型名、消息和 traceback。

    返回:
        无。

    异常:
        无。启动状态文件不存在、无法解析、内容不是 JSON 对象或当前阶段已不是
        ``booting`` 时直接跳过：失败上报自身崩溃会掩盖原始启动错误。

    副作用:
        当启动状态文件处于 ``booting`` 阶段时，原子覆盖写入 ``failed`` 状态，
        并带上 ``step="lifespan"``、异常类型、异常消息与完整 traceback。
    """
    boot_state_file = boot_state_file_from_env()
    if boot_state_file is None:
        return
    try:
        current = read_json_object(boot_state_file)
    except JsonFileError:
        # 文件缺失/损坏/顶层非对象一律按「无启动状态」处理：失败上报自身崩溃会掩盖原始异常。
        current = {}
    if current.get("phase") != Constant.Boot.BOOTING:
        return
    write_bootstate(
        boot_state_file,
        Constant.Boot.FAILED,
        step="lifespan",
        error_type=type(exc).__name__,
        error_message=str(exc),
        traceback_text=traceback.format_exc(),
    )


def _mark_boot_stopped() -> None:
    """在应用优雅关闭时写入 ``stopped`` 启动状态。

    仅在启用了启动状态文件（环境变量 ``CODING_AGENT_BOOT_STATE_FILE``）时生效。

    参数:
        无。

    返回:
        无。

    异常:
        无。

    副作用:
        可能原子写入启动状态文件。
    """
    boot_state_file = boot_state_file_from_env()
    if boot_state_file is not None:
        write_bootstate(boot_state_file, Constant.Boot.STOPPED)


def _ensure_system_cosir_dir() -> None:
    """幂等创建系统级 ``.cosir`` 目录，失败降级不阻断启动。

    系统级 ``.cosir`` 用于承载跨 workspace 的系统级配置：**目录名固定为 ``.cosir``**，
    位置由 ``system_cosir_dir()`` 给出（macOS 为 ``~/.cosir``、Windows 为
    ``%USERPROFILE%\\.cosir``；其他平台由桌面宿主注入的数据根（Electron 应用数据目录）下的
    ``.cosir``；直接运行后端时 macOS/Windows 使用用户主目录，其他平台未注入数据根即启动报错）。
    workspace 级 ``.cosir`` 由 ``WorkspaceService`` 在创建工作区时创建，与本函数无关。

    参数:
        无。

    返回:
        无。

    异常:
        无：目录创建失败只记 error 日志，不向上抛出，避免元数据目录不可用阻断后端启动。

    副作用:
        在 ``system_cosir_dir()`` 创建目录与空白的全局 ``AGENTS.md``、主 Agent 提示词（已存在则幂等跳过）；创建成功
        写 ``system_cosir_initialized`` info 日志，失败写 ``system_cosir_init_failed``
        error 日志。
    """

    cosir_dir = system_cosir_dir()
    instruction_file = system_instruction_file()
    try:
        cosir_dir.mkdir(parents=True, exist_ok=True)
        # 全局 AGENTS.md 与主 Agent 提示词先建成空文件，用户可以就地编辑；读取方（系统提示词、Agent
        # 注册表）只读它们，不在读取时建文件。
        for blank_file in (instruction_file, system_main_agent_prompt_file()):
            if not blank_file.exists():
                file_store.write_text_atomic(blank_file, "", root=cosir_dir)
    except OSError as exc:
        log.exception(
            "system_cosir_init_failed",
            extra={
                "msg": "failed to initialize system metadata dir, skipped",
                "data": {
                    "cosir_dir": str(cosir_dir),
                    "error": str(exc),
                    "errno": getattr(exc, "errno", None),
                },
            },
        )
        return
    log.info(
        "system_cosir_initialized",
        extra={
            "msg": "system metadata dir initialized",
            "data": {"cosir_dir": str(cosir_dir)},
        },
    )
