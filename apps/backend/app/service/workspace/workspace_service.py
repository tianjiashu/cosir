"""Workspace orchestration service.

单一职责：编排工作区的创建、列表查询、受闸门保护的未开始会话取或建，以及 workspace 级联删除。
删除 workspace 时在一个 SQLite 写事务内清理会话树、全部子产物和 workspace 记录。

职责边界：
- 负责：工作区创建、列表查询、workspace/session 写闸门和级联删除编排（会话产物删除委托给
  ``SessionService``，单表写入委托给对应 CRUD）。
- 不负责：直接 SQL 操作（委托给 ``WorkspaceCrud``/``SessionCrud``）；单会话粒度的级联删除细节
  （委托给 ``SessionService``）。
"""

import asyncio
from pathlib import Path

from app.common.config.configuration import get_agent_registry
from app.common.config.logging.logger import log
from app.core.context.prompt_sources.cache import projection_cache
from app.core.tool.multi_agent.session_tool_scope import main_agent_tool_surface
from app.common.host_platform import HostPlatform
from app.models.errors.deletion_errors import DeletionBusyError
from app.models.errors.request_rejected import RejectionKind, RequestRejected
from app.models.session.session_record import SessionRecord
from app.models.workspace_record import WorkspaceRecord
from app.service import depends as service_depends
from app.service.configuration.extension_scope import ExtensionScope
from app.service.configuration.mcp.configuration_service import MCPConfigurationService
from app.service.configuration.mcp.machine_state import MCPMachineState
from app.service.file_browser.location.workspace_location import WorkspaceLocation
from app.session_runtime.workspace_operation_registry import workspace_operations
from app.storage.store_engines import main_db_factory
from app.storage.write_transaction import begin_immediate
from app.common.path.file_identity import (
    FileIdentity,
    RootDirectory,
    UnsupportedFileSystemError,
)
from app.common.path.workspace_cosir import (
    workspace_agent_config_dir,
    workspace_attachment_dir,
    workspace_cosir_dir,
    workspace_cosir_skills_dir,
)


class WorkspaceRootRejectedError(RequestRejected):
    """选的工作区根目录不能用（不是绝对路径、不是已存在的目录、磁盘不提供文件号）；``message`` 说明原因。"""

    code = "WORKSPACE_ROOT_INVALID"
    kind = RejectionKind.INVALID


class WorkspaceService:
    """Orchestrate workspace creation, queries, and cascade deletion."""

    def __init__(self) -> None:
        """初始化工作区 service。

        参数:
            无。

        返回:
            无。

        异常:
            RuntimeError: 如果 storage 尚未初始化。

        副作用:
            从 service 依赖入口取得 CRUD / service 单例并保存引用。
        """

        self._workspace = service_depends.get_workspace_crud()
        self._session_crud = service_depends.get_session_crud()
        self._session_service = service_depends.get_session_service()

    def create_workspace(self, name: str, root_path: str) -> WorkspaceRecord:
        """创建或复用工作区：若数据库中已存在相同规范化路径的工作区则复用，否则新建。

        参数:
            name: 工作区名称；为空白时新建分支回退为根目录名。复用分支忽略此值、保留既有名称。
            root_path: 工作区根目录的绝对路径。

        返回:
            已持久化的 ``WorkspaceRecord``。路径已存在时返回既有记录；否则返回新建记录。

        异常:
            WorkspaceRootRejectedError: 当 ``root_path`` 去除首尾空白后为空、非绝对路径、不存在、非目录，
                或所在磁盘不提供文件号（无法可靠判定哪些文件在工作区内）时抛出。
                注意 ``name`` 为空白不会抛错，新建分支会回退为根目录名。

        副作用:
            新建分支：向 ``workspaces`` 表插入一行记录，之后推送工作区列表失效。
            复用分支：不写入任何记录、保留既有名称。
            两个分支都会确保根目录下的 ``.cosir`` 元数据区存在（见 ``_init_cosir_metadata``，
            目录已存在则幂等跳过，失败降级不阻断创建）。
        """
        normalized_path = self._normalize_root_path(root_path)
        existing = self._find_by_path(normalized_path)
        if existing is not None:
            log.info(
                "workspace_reused",
                extra={
                    "msg": "workspace reused by existing root_path",
                    "data": {
                        "workspace_id": existing.id,
                        "name": existing.name,
                        "root_path": normalized_path,
                    },
                },
            )
            self._init_cosir_metadata(existing.name, normalized_path)
            return existing

        record = self._workspace.create(
            name.strip() or Path(normalized_path).name,
            normalized_path,
        )
        self._init_cosir_metadata(name, normalized_path)
        service_depends.get_session_feed().publish_workspaces()
        return record

    def _find_by_path(self, normalized_path: str) -> WorkspaceRecord | None:
        """在已注册工作区中按规范化路径查找等价记录。

        等价判定见 ``_same_path``：按目录身份比较，大小写、firmlink 写法不同的同一目录判为同一个。

        参数:
            normalized_path: 经 ``_normalize_root_path`` 得到的绝对规范化路径。

        返回:
            首个路径等价的 ``WorkspaceRecord``；无匹配时返回 ``None``。

        异常:
            sqlalchemy.exc.SQLAlchemyError: 如果底层查询失败。

        副作用:
            无（仅读取）。
        """

        for workspace in self._workspace.list_all():
            if self._same_path(workspace.root_path, normalized_path):
                return workspace
        return None

    def _init_cosir_metadata(self, name: str, normalized_path: str) -> None:
        """在工作区根目录初始化 ``.cosir`` 元数据区，失败降级不阻断创建。

        参数:
            name: 工作区名称，仅用于日志上下文。
            normalized_path: 工作区根目录的规范化绝对路径。

        返回:
            无。

        异常:
            无；目录创建失败仅记 error 日志，不向上抛出。

        副作用:
            在 ``<root_path>/.cosir`` 及 ``Attachment`` / ``agents`` / ``skills`` 子目录创建目录（已存在则幂等
            跳过）。共享 Skill 目录 ``.agents/skills`` 不预建：它在 ``.cosir`` 外、归其他工具，空目录只会
            出现在用户仓库里。
        """
        cosir_dir = workspace_cosir_dir(normalized_path)
        # agents / skills 是用户放置自定义子 Agent 与 cosir 专属 Skill 的位置：装载路径只在目录存在时
        # 读到内容，因此不建目录就等于「配置永远为空，且用户不知道往哪放」。
        children = (
            workspace_attachment_dir(normalized_path),
            workspace_agent_config_dir(normalized_path),
            workspace_cosir_skills_dir(normalized_path),
        )
        try:
            cosir_dir.mkdir(parents=True, exist_ok=True)
            for child in children:
                child.mkdir(parents=True, exist_ok=True)
            log.info(
                "workspace_cosir_initialized",
                extra={
                    "msg": "workspace metadata dir initialized",
                    "data": {
                        "workspace_name": name,
                        "root_path": normalized_path,
                        "cosir_dir": str(cosir_dir),
                        "created_dirs": [str(child) for child in children],
                    },
                },
            )
        except OSError as exc:
            # 元数据目录非运行关键路径：降级处理，避免阻断工作区创建。
            log.exception(
                "workspace_cosir_init_failed",
                extra={
                    "msg": "failed to initialize workspace metadata dir, skipped",
                    "data": {
                        "workspace_name": name,
                        "root_path": normalized_path,
                        "cosir_dir": str(cosir_dir),
                        "error": str(exc),
                        "errno": getattr(exc, "errno", None),
                    },
                },
            )

    @staticmethod
    def _normalize_root_path(root_path: str) -> str:
        """校验工作区根目录并返回系统报出的规范路径（磁盘上的大小写，链接与 firmlink 已解开）。

        存规范路径而不是保留输入写法的 ``resolve()``：文件浏览器按句柄取真实路径做范围校验，登记写法与磁盘
        不一致时曾让每个文件都 403。添加时就用 ``RootDirectory.at`` 把关：磁盘不提供文件号就拒绝添加，
        让用户在开始干活前换个位置，而不是之后在读写时才失败。
        """
        candidate = Path(root_path.strip()).expanduser()
        if not candidate.is_absolute():
            raise WorkspaceRootRejectedError(
                "工作区目录必须是绝对路径", diagnostic=f"root_path is not absolute: {root_path}"
            )
        if not candidate.exists() or not candidate.is_dir():
            raise WorkspaceRootRejectedError(
                "工作区目录不存在或不是文件夹", diagnostic=f"root_path is not a directory: {candidate}"
            )
        try:
            RootDirectory.at(candidate)
        except UnsupportedFileSystemError as exc:
            raise WorkspaceRootRejectedError(
                "这个磁盘不提供可靠的文件识别，cosir 无法判断哪些文件在工作区内；请把项目放到本机磁盘",
                diagnostic=f"file system without file ids: {candidate}",
            ) from exc
        return str(HostPlatform.current().canonical_path(candidate))

    @staticmethod
    def _same_path(left: str, right: str) -> bool:
        """两个工作区根是否同一个目录：按目录身份比较（大小写敏感的卷上同名不同大小写的两个目录不会被
        误合并）；已登记的目录不在了就退回规范路径字面相等。"""
        try:
            return FileIdentity.of(left) == FileIdentity.of(right)
        except OSError:
            return left == right

    def list_workspaces(self) -> list[WorkspaceRecord]:
        """列出全部工作区。

        参数:
            无。

        返回:
            全部工作区记录列表；无数据时为空列表。

        异常:
            sqlalchemy.exc.SQLAlchemyError: 如果底层查询失败。

        副作用:
            无（仅读取）。
        """
        return self._workspace.list_all()

    def get_workspace(self, workspace_id: int) -> WorkspaceRecord:
        """按标识取单个工作区。

        参数:
            workspace_id: 工作区标识。

        返回:
            对应的工作区记录。

        异常:
            KeyError: 如果指定工作区不存在。
            sqlalchemy.exc.SQLAlchemyError: 如果底层查询失败。

        副作用:
            无（仅读取）。
        """
        return self._workspace.get(workspace_id)

    def get_or_create_unstarted_session(self, workspace_id: int) -> SessionRecord:
        """取这个工作区未开始的会话，没有就建一个；每个工作区至多一个。

        新会话页在第一次需要 Session 时调用（开终端、开浏览器标签、发首条消息）：Session 级资源
        只按 Session 寻址，所以先有这一行；它不进侧栏，首个 Run 建立后原地成为普通会话
        （``SessionRecord.unstarted``），没用上的留着下次复用，不回收。查找与创建都在 workspace
        闸门内，并发调用拿到同一个。标题留空，由标题支线生成；界面对空标题显示「新会话」。

        异常:
            KeyError: 如果 workspace 不存在。
            DeletionBusyError: 如果 workspace 正在结构性删除。

        副作用:
            新建时向主库写入一个 session，提交后推送该工作区的目录失效；不会启动 Run。
        """

        try:
            with workspace_operations.operation(workspace_id, timeout=10):
                self._workspace.get(workspace_id)
                for existing in self._session_crud.list_by_workspace(workspace_id):
                    if existing.unstarted:
                        return existing
                session = self._session_service.create_session(
                    workspace_id, "", tool_surface=main_agent_tool_surface()
                )
        except TimeoutError as exc:
            raise DeletionBusyError("workspace", workspace_id) from exc
        service_depends.get_session_feed().publish_catalog(session.workspace_id, session.session_type)
        return session

    async def delete_workspace_tree(self, workspace_id: int) -> None:
        """删除 workspace 的用户用例：先在锁外停下其下全部 Session 的 actor，再删除记录。

        停止与回滚的协议见 ``SessionService.stop_then_delete``，这里只提供「工作区下的全部 Session」与
        「删除工作区」两件事。

        异常:
            KeyError: 工作区不存在。
            DeletionBusyError: workspace 正被其他结构性操作占用。
        """

        workspace = await asyncio.to_thread(self.get_workspace, workspace_id)
        # 先于删除取消这个工作区进行中的 MCP 登录授权：授权在事件循环上运行，删除在工作线程里丢掉本机记录，
        # 不先取消，迟到的授权结果会把已删除作用域的记录写回来。
        MCPConfigurationService.cancel_authorizations(ExtensionScope.workspace(workspace.root_path))
        await self._session_service.stop_then_delete(
            lambda: set(self._session_crud.list_ids_by_workspace(workspace_id)),
            lambda: self.delete_workspace(workspace_id),
        )

    def delete_workspace(self, workspace_id: int) -> None:
        """在单个事务内原子删除 workspace 及其全部 session 产物；调用方须已停下其下 Session 的 actor。

        删除前先校验工作区存在（不存在则抛 ``KeyError``），取得 workspace 闸门（不取各 Session 的
        闸门：actor 已在 :meth:`delete_workspace_tree` 里停下），再在单个 ``BEGIN IMMEDIATE`` 事务
        内重新读取 session 树。所有 session 产物与 workspace 行必须一并提交；任一步失败都会整体回滚（停止
        之后才新建的 Session 会让剩余行检查失败）。提交后才卸载进程内 runtime space。

        参数:
            workspace_id: 待删除的工作区标识。

        返回:
            无。

        异常:
            KeyError: 如果指定工作区不存在。
            DeletionBusyError: 如果 workspace 或其 session 正在运行不可并发的操作。
            sqlalchemy.exc.SQLAlchemyError: 如果级联删除失败（事务回滚）。

        副作用:
            删除工作区下全部 session 树（session / turn / run / trace / delegation / context）及其
            运行期引用；并删除 ``workspaces`` 表记录（旧 Runtime
            事件体系已删除，不再参与级联删除）；提交后推送工作区列表失效，并卸载该根路径在 Agent profile
            注册表中的作用域缓存（见 :meth:`_drop_workspace_config_scopes`）。
        """

        try:
            with workspace_operations.operation(workspace_id, timeout=10):
                log.info(
                    "workspace_delete_start",
                    extra={
                        "msg": "workspace delete started",
                        "data": {"workspace_id": workspace_id},
                    },
                )
                deleted_session_ids: set[int] = set()
                with begin_immediate(main_db_factory()) as db:
                    workspace_record = self._workspace.get_in_db(db, workspace_id)
                    root_session_ids = self._session_crud.list_root_ids_by_workspace(
                        workspace_id, db=db
                    )
                    for session_id in root_session_ids:
                        deleted_session_ids |= self._session_service.delete_session_tree_in_db(
                            session_id, db
                        )
                    remaining_session_ids = set(
                        self._session_crud.list_ids_by_workspace(workspace_id, db=db)
                    )
                    if remaining_session_ids:
                        raise RuntimeError(
                            "workspace contains session rows outside a deletable session tree: "
                            f"{sorted(remaining_session_ids)}"
                        )
                    self._workspace.delete_in_db(db, workspace_id)
                self._session_service.finalize_deleted_session_spaces(frozenset(deleted_session_ids))
                if service_depends.get_file_browser_service.cache_info().currsize:
                    service_depends.get_file_browser_service().invalidate(
                        WorkspaceLocation(workspace_id)
                    )
                self._drop_workspace_config_scopes(workspace_record.root_path)
        except TimeoutError as exc:
            raise DeletionBusyError("workspace", workspace_id) from exc
        service_depends.get_session_feed().publish_workspaces()
        log.info(
            "workspace_deleted",
            extra={"msg": "workspace deleted", "data": {"workspace_id": workspace_id}},
        )

    @staticmethod
    def _drop_workspace_config_scopes(root_path: str) -> None:
        """卸载已删除 workspace 的 Agent 配置作用域与提示词来源投影缓存，并丢掉它的 MCP 本机测试记录。

        为什么需要：Agent 配置注册表为每个读过的作用域留一份快照（见 ``AgentProfileRegistry``），
        workspace 删除后不再有人读它，丢掉快照释放内存（再读时按签名从磁盘重建，内容不会过时）。
        MCP 测试记录按工作区路径存放，同一路径换成
        另一个仓库时命令字面可能相同、内容却变了，所以一并丢掉、要求重新测试。清理在数据库提交成功后
        进行，与运行期缓存回收同一时机。

        参数:
            root_path: 被删除 workspace 的根路径。

        返回:
            无。

        异常:
            ValueError: 根路径为空（不应出现；数据库中的 ``root_path`` 非空）。

        副作用:
            清空注册表中该根路径作用域的索引与已装载标记；改写系统级 MCP 测试记录文件。
        """

        get_agent_registry().drop_scope(root_path)
        projection_cache.drop_scope(root_path)
        MCPMachineState.drop_scope(ExtensionScope.workspace(root_path))
