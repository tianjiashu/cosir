"""后端应用启动入口。

开发环境通过 ``python -m app`` 从 ``apps/backend`` 目录启动；桌面发布版由 PyInstaller
冻结入口调用本模块，后端进程的创建、监控和清理由 Electron 桌面宿主负责；宿主消失时后端经
``app.parent_watch`` 自行退出。

可通过环境变量覆盖运行参数：

- ``CODING_AGENT_PORT``：监听端口，默认 ``8000``。
- ``CODING_AGENT_RELOAD``：是否开启热重载，默认 ``true``。
- ``CODING_AGENT_LOG_LEVEL``：uvicorn 日志级别，默认 ``info``。
- ``CODING_AGENT_HOST_TOKEN``：宿主工具链路的认证 token，由桌面宿主随机生成并注入；缺失时
  ``/host/link`` 拒绝一切连接（见 ``app.tools.client_tools.host_link``）。
"""

import os
import sys
import traceback

import uvicorn
from uvicorn.main import STARTUP_FAILURE
from uvicorn.supervisors import ChangeReload

from app.bootstate import (
    boot_state_file_from_env,
    write_bootstate,
)
from app.common.config.constant import Constant
from app.common.config.logging.configuration import configure_logging
from app.common.config.settings import Settings
from app.common.path import system_cosir as paths
from app.parent_watch import install_parent_watch_from_env
from app.server_stopping import StopAnnouncingServer
from app.service.depends import initialize_service_dependencies
from app.tools.shell.login_environment import apply_login_shell_environment


def _serve(config: uvicorn.Config) -> None:
    """照 ``uvicorn.run`` 的分派运行服务，只把 ``Server`` 换成 ``StopAnnouncingServer``。

    开发期热重载由 ``ChangeReload`` 在子进程里运行同一个服务实例；启动失败（如端口被占）以 uvicorn 的
    ``STARTUP_FAILURE`` 退出，桌面宿主据非零退出码判定失败。
    """

    server = StopAnnouncingServer(config)
    try:
        if config.should_reload:
            ChangeReload(config, target=server.run, sockets=[config.bind_socket()]).run()
        else:
            server.run()
    except KeyboardInterrupt:
        pass
    if not server.started and not config.should_reload:
        sys.exit(STARTUP_FAILURE)


def main() -> None:
    """解析配置、初始化存储与日志并启动 uvicorn 开发服务器。

    启动初期先写入 ``booting`` 启动状态，便于桌面端 supervisor 在进程崩溃瞬间
    拿到结构化失败原因；任何未捕获异常都会写入 ``failed`` 启动状态后再向上抛出，
    使进程以非零退出码结束。

    参数:
        无。

    返回:
        无。

    异常:
        RuntimeError: 未注入 ``CODING_AGENT_DATA_DIR`` 且当前平台不是 macOS / Windows，无法确定
            数据根时。
        其余启动期异常（如日志目录不可写的 ``OSError``）：捕获后写入 ``failed`` 启动状态并
            原样向上抛出。

    副作用:
        非 Windows 上先把用户登录 shell 的环境合并进进程环境（见 ``login_environment``）；
        初始化主 SQLite 存储引擎；向 ``logs/backend-YYYY-MM-DD.log`` 挂载按日期和
        ``Constant.Logging.MAX_BYTES`` 大小轮转的固定 JSONL 文件日志处理器；按需启动
        uvicorn 进程；按环境决定是否写入系统级 ``.cosir/runtime/backend.bootstate.json``
        启动状态文件，系统级目录由 ``app.common.path.system_cosir`` 按平台解析。
    """
    boot_state_file = boot_state_file_from_env()
    try:
        if boot_state_file is not None:
            write_bootstate(boot_state_file, Constant.Boot.BOOTING, step="start")

        # 先按固定路径安装最小日志管线，覆盖 Settings.load 和依赖初始化失败窗口。
        configure_logging(log_dir=paths.LOG_DIR)
        # 必须早于 Settings.load 与一切子进程派生，原因见 login_environment 模块说明。
        if boot_state_file is not None:
            write_bootstate(boot_state_file, Constant.Boot.BOOTING, step="resolve_shell_env")
        apply_login_shell_environment()
        Settings.load()
        initialize_service_dependencies()
        configure_logging(
            log_dir=paths.LOG_DIR,
            max_bytes=Constant.Logging.MAX_BYTES,
            backup_count=Constant.Logging.BACKUP_COUNT,
        )
        port = int(os.environ.get("CODING_AGENT_PORT", "8000"))
        reload_enabled = os.environ.get("CODING_AGENT_RELOAD", "true").lower() == "true"
        log_level = os.environ.get("CODING_AGENT_LOG_LEVEL", "info").lower()
        install_parent_watch_from_env()

        _serve(
            uvicorn.Config(
                "app.app:app",
                host="127.0.0.1",
                port=port,
                reload=reload_enabled,
                log_level=log_level,
                log_config=None,
                access_log=False,
                ws_ping_interval=30,
                ws_ping_timeout=90,
                # 长连接在关闭第一步就收到通告、自己结束（``app.server_stopping``）；这个上限只兜底其他还在
                # 处理的请求。到时限后 uvicorn 取消剩余任务再进入 lifespan 关闭；宿主的宽限期
                # （``STOP_GRACE_MS``）须大于这里加上收尾耗时。
                timeout_graceful_shutdown=2,
            )
        )
    except Exception as exc:
        if boot_state_file is not None:
            write_bootstate(
                boot_state_file,
                Constant.Boot.FAILED,
                error_type=type(exc).__name__,
                error_message=str(exc),
                traceback_text=traceback.format_exc(),
            )
        # 保持非零退出码，使桌面端 supervisor 能通过进程退出感知失败。
        raise


if __name__ == "__main__":
    main()
