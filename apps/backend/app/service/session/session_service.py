"""Session 用例：创建（固化工具 schema）、分叉、删除，以及当前 Run 与派生树的读取。

- 分叉在工作区闸门内一个写事务里完成，切点、初始配置与历史复制的规则在 ``ForkSource``；
- 删除 = 停止 + 删除记录：停止协议在 :meth:`SessionService.stop_then_delete`（工作区删除共用），
  记录在一个事务里按后序级联删除，提交后回收 Session 级资源与 runtime space；
- 不负责 Run 的调度与执行（``core/session_actor.py``），也不直接写 SQL（经各 CRUD）。
"""

import asyncio
from collections.abc import Callable
from typing import TypeVar

from sqlalchemy.orm.session import Session as DbSession

from app.common.config.logging.logger import log
from app.core.orchestration.outstanding_work import OutstandingWork
from app.core.workflow.message_queue.message_bodies import ADVANCING_KINDS
from app.core.workflow.message_queue.session_message import SessionMessage
from app.models.errors.deletion_errors import DeletionBusyError, SessionNotDeletableError
from app.models.run.run_record import RunRecord
from app.models.run.run_status import RunStatus
from app.models.session.session_command_errors import SessionCommandConflictError
from app.models.session.session_extra import SessionExtra, SessionFork
from app.models.session.session_fork_errors import SessionForkConflictError
from app.models.session.session_kind import (
    USER_FACING_SESSION_TYPES,
    SessionType,
)
from app.models.session.session_record import SessionRecord
from app.models.session.session_tool_surface import SessionToolSurface
from app.models.terminal_permissions import TerminalPermissionMode
from app.service import depends as service_depends
from app.service.session.fork_source import ForkCut, ForkSource
from app.session_runtime.session_runtime_space_registry import session_runtime_spaces
from app.session_runtime.workspace_operation_registry import workspace_operations
from app.storage.store_engines import main_db_factory
from app.storage.write_transaction import begin_immediate
from app.tools.terminal_runtime.permissions.sandbox_capability import (
    SandboxCapability,
    worker_sandbox,
)

_T = TypeVar("_T")




class SessionService:
    """Orchestrate session creation, lifecycle management, and execution-status derivation."""

    def __init__(self) -> None:
        """初始化会话 service。

        参数:
            无。

        返回:
            无。

        异常:
            RuntimeError: 如果 storage 尚未初始化。

        副作用:
            从 service 依赖入口取得 CRUD 单例并保存引用。
        """

        self._session_register = session_runtime_spaces
        self._session = service_depends.get_session_crud()
        self._turn = service_depends.get_run_crud()
        self._state = service_depends.get_conversation_state_service()
        self._session_context_crud = service_depends.get_session_context_crud()
        self._db_factory = main_db_factory()

    def create_session(
        self,
        workspace_id: int,
        title: str,
        *,
        session_type: SessionType = SessionType.USER,
        deriver_session_id: int | None = None,
        db: DbSession | None = None,
        extra: SessionExtra | None = None,
        tool_surface: SessionToolSurface | None = None,
        derivation_depth: int = 0,
        terminal_permission_mode: TerminalPermissionMode | None = None,
    ) -> SessionRecord:
        """创建 Session 并固化它的工具面。

        工具面由调用方固化后传入、本方法不自行推导：主 Agent Session 的由
        ``session_tool_scope.main_agent_tool_surface`` 解析，委派由调用方选定后经 ``freeze_tool_surface``
        固化。传入 ``None`` 持久化为空工具面，即该 Session 运行期没有可调用工具。

        参数:
            deriver_session_id: 委派子 Session 的父 Session 标识。
            db: 传入时加入调用方事务。
            derivation_depth: 派生深度（见 ``core.orchestration.derivation.Derivation.child_depth``）。
            terminal_permission_mode: 会话的终端权限；``None`` 取本机默认（见
                ``_default_terminal_permission_mode``）。委派子 Agent 由派生方传入它当时的有效权限。
        """

        frozen = tool_surface or SessionToolSurface()
        session = self._session.create(
            workspace_id=workspace_id,
            title=title,
            session_type=session_type,
            deriver_session_id=deriver_session_id,
            extra=extra,
            tool_surface=frozen,
            db=db,
            derivation_depth=derivation_depth,
            terminal_permission_mode=terminal_permission_mode or self._default_terminal_permission_mode(),
        )
        log.info(
            "session_tool_schemas_frozen",
            extra={
                "msg": "Session 创建时已固化工具 schema",
                "data": {
                    "session_id": session.id,
                    "session_type": session_type,
                    "derivation_depth": derivation_depth,
                    "tool_count": len(frozen.schemas),
                    "deferred_tools": frozen.deferred,
                },
            },
        )
        return session

    def list_session_ids_to_dispatch(self) -> set[int]:
        """启动时需要拉起 actor 的 Session：外部队列有能推进的消息，或当前 Run 挂起等唤醒。

        进程重启后 actor 不会自动恢复：这些 Session 若没人访问，已到达的消息不会被处理、挂起的 Run
        也等不到唤醒。遗留 running Run 已由恢复流程收敛为 cancelled，不在此列；只有通知的 Session
        也不在此列——通知不推进 Run，随它下次被驱动时并入（见 ``ADVANCING_KINDS``）。
        """
        from app.models.run.run_status import RunStatus
        from app.storage.crud.session_message_crud import SessionMessageCrud

        with self._db_factory() as db:
            pending = SessionMessageCrud().list_session_ids_with_pending(db, kinds=ADVANCING_KINDS)
            suspended = self._session.list_ids_with_current_run_status(
                RunStatus.SUSPENDED.value, db=db
            )
        return {*pending, *suspended}

    def list_derived_sessions(self, session_id: int) -> list[SessionRecord]:
        """返回该 Session 直接派生的 Session：委派的子 Agent（挂在它的派生子树下）。

        异常:
            KeyError: Session 不存在。
        """
        self._session.get(session_id)
        return self._session.list_by_deriver(session_id)

    def list_derivation_tree(self, session_id: int) -> list[SessionRecord]:
        """返回该 Session 派生树里的全部 Session（不含自己），先序：每个 Session 紧跟在它的派生方之后，
        同一派生方的按 id（创建先后）。派生关系只朝上（``deriver_session_id``），树不会成环。

        异常:
            KeyError: Session 不存在。
        """
        self._session.get(session_id)
        return self._session.list_derivation_tree(session_id)

    def derives_from(self, session: SessionRecord, ancestor_id: int) -> bool:
        """``session`` 是否在 ``ancestor_id`` 的派生树里：沿派生方一路往上，能走到它。

        派生方随派生子树一起删除；``session`` 是删除前读到的旧记录时链在被删处断开，之上不再算祖先。
        """
        return any(deriver.id == ancestor_id for deriver in self._session.list_deriver_chain(session))

    def require_current_run(self, session_id: int) -> RunRecord | None:
        """返回存在的会话的当前 Run（Session 的 ``current_run_id`` 指针）；会话尚无 Run 时返回 ``None``。

        调度入口要让不存在的 Session 以 ``KeyError`` 上浮（接入层映射为 404），不能把「Session 不存在」
        误读成「尚无 Run」，所以 Session 必须先读到、不吞异常。

        异常:
            KeyError: 如果指定会话不存在。
        """

        session = self._session.get(session_id)
        # 新建的 Session 还没有 Run：按 ``None`` 去取 Run 会得到 ``KeyError(None)``，被接入层误报为
        # 「session not found」。
        if session.current_run_id is None:
            return None
        return self._turn.get(session.current_run_id)

    def get_session(self, session_id: int) -> SessionRecord:
        """按标识取单个会话。

        参数:
            session_id: 会话标识。

        返回:
            对应的 ``SessionRecord``；执行状态不在这里，见 ``SessionFeed``。

        异常:
            KeyError: 如果指定会话不存在。
            sqlalchemy.exc.SQLAlchemyError: 如果底层查询失败。

        副作用:
            无（仅读取）。
        """
        return self._session.get(session_id)

    def update_title(self, session_id: int, title: str) -> None:
        """写入 Session 标题，真的变了才推送目录失效。

        不进 Session 闸门：单列覆盖，与 Run 调度、删除没有需要互斥的不变量。

        异常:
            KeyError: Session 不存在（含已被删除）。
        """
        if self._session.update_title(session_id, title):
            service_depends.get_session_feed().publish_session_catalog(session_id)

    # 用户该来看的结局：被停止是用户自己做的（上游收回、删除也不给用户看），挂起还没有结局。
    _RESULT_STATUSES = frozenset({RunStatus.COMPLETED.value, RunStatus.FAILED.value})

    def record_run_result(self, run: RunRecord) -> None:
        """Run 落定后记下侧栏会话有新结果没看（只由 ``SessionActor`` 的唯一落定点调用），变了才推送状态。

        委派子 Agent 的结果汇报给派生方、不给用户看，不记。用户正开着这个会话时也照记：前端看到后
        立刻发已读命令，「正在看」只有前端知道（会话页保活时订阅还在，但用户不一定在看）。

        异常:
            KeyError: Session 不存在（落定与删除交错）。
        """
        if run.status not in self._RESULT_STATUSES:
            return
        if self._session.get(run.session_id).session_type not in USER_FACING_SESSION_TYPES:
            return
        if self._session.set_result_unread(run.session_id, True):
            service_depends.get_session_feed().publish_status(run.session_id)

    def mark_result_read(self, session_id: int) -> None:
        """用户看过了这个会话的结果（前端在会话页可见、窗口有焦点时发），变了才推送状态。

        不进 Session 闸门：单个 JSON 字段原地改写，与调度、删除没有需要互斥的不变量。

        异常:
            KeyError: Session 不存在。
        """
        if self._session.set_result_unread(session_id, False):
            service_depends.get_session_feed().publish_status(session_id)

    async def fork_session(
        self,
        source_session_id: int,
        *,
        turn: int,
    ) -> SessionRecord:
        """从一条回复（按它所在的回合 ``turn``）分叉：新 Session 继承到这一回合结尾为止的上下文。"""

        supervisor = asyncio.create_task(
            asyncio.to_thread(
                self._fork_at_turn,
                source_session_id,
                turn,
            )
        )
        try:
            return await asyncio.shield(supervisor)
        except asyncio.CancelledError:
            # 持锁与 SQLite worker 属于 supervisor，而不是 HTTP 请求协程；请求
            # 被重复取消时仍由 supervisor 完成事务并负责释放 workspace 操作闸门。
            supervisor.add_done_callback(self._consume_detached_fork_result)
            raise

    @staticmethod
    def _consume_detached_fork_result(task: asyncio.Task[SessionRecord]) -> None:
        """消费被取消请求遗留的 supervisor 结果，避免后台异常无人观察。"""

        if task.cancelled():
            return
        try:
            task.result()
        except asyncio.CancelledError:
            return
        except BaseException as exc:
            log.exception(
                "session_fork_detached_worker_failed",
                extra={
                    "msg": "已取消请求的 fork supervisor 执行失败",
                    "data": {"error_type": type(exc).__name__, "error": str(exc)[:500]},
                },
            )

    def _fork_at_turn(self, source_session_id: int, turn: int) -> SessionRecord:
        """手动分叉：切在所选回复这一回合的结尾（规则见 ``ForkSource.cut_after_turn``）。"""
        return self._fork(
            source_session_id,
            lambda source: source.cut_after_turn(turn),
            title=None,
            session_type=SessionType.USER_FORK,
            depth=0,
        )

    def delegate_with_context(
        self,
        source_session_id: int,
        *,
        run_id: int,
        tool_call_id: str,
        title: str,
        derivation_depth: int,
        terminal_permission_mode: TerminalPermissionMode,
        narrowed_root: str | None = None,
    ) -> SessionRecord:
        """带上下文的委派：复制到这次调用为止（``ForkSource.cut_before_call``），建出挂在来源派生子树下的只读
        委派会话。

        身份（系统提示词、工具面、发起配置）随上下文复制，接上来源的提示词缓存；它不是用户能操作的
        对话，需要用户界面的工具由运行期准入拒绝（``session_tool_scope.banned_tools``）。
        ``terminal_permission_mode`` 是发起方此刻的有效权限，与不带上下文的委派一致。
        """
        return self._fork(
            source_session_id,
            lambda source: source.cut_before_call(run_id, tool_call_id),
            title=title,
            session_type=SessionType.DELEGATED,
            depth=derivation_depth,
            deriving_call_id=tool_call_id,
            narrowed_root=narrowed_root,
            deriver_session_id=source_session_id,
            terminal_permission_mode=terminal_permission_mode,
        )

    def _fork(
        self,
        source_session_id: int,
        cut: Callable[[ForkSource], ForkCut],
        *,
        title: str | None,
        session_type: SessionType,
        depth: int,
        deriving_call_id: str | None = None,
        narrowed_root: str | None = None,
        deriver_session_id: int | None = None,
        terminal_permission_mode: TerminalPermissionMode | None = None,
    ) -> SessionRecord:
        """复制上下文建会话：工作区闸门内一个写事务里完成 :meth:`copy_into`，提交后推送目录失效。

        Agent 发起的复制在父 Run 运行中建出，侧栏只能经推送得知（委派不进侧栏，推送那一侧自己过滤）。

        异常:
            SessionForkConflictError: 来源不能复制成这类会话，或工作区有其他结构性操作（``WORKSPACE_BUSY``）。
            ``cut`` 抛出的异常原样上浮。
        """
        source = self._session.get(source_session_id)
        try:
            with (
                workspace_operations.operation(source.workspace_id, timeout=10),
                begin_immediate(self._db_factory) as db,
            ):
                target = self.copy_into(
                    db,
                    source_session_id,
                    cut,
                    title=title,
                    session_type=session_type,
                    depth=depth,
                    extra=SessionExtra(deriving_call_id=deriving_call_id),
                    narrowed_root=narrowed_root,
                    deriver_session_id=deriver_session_id,
                    terminal_permission_mode=terminal_permission_mode,
                )
        except TimeoutError as exc:
            raise SessionForkConflictError(
                "WORKSPACE_BUSY", "workspace has an active structural operation"
            ) from exc
        service_depends.get_session_feed().publish_catalog(target.workspace_id, target.session_type)
        return target

    def copy_into(
        self,
        db: DbSession,
        source_session_id: int,
        cut: Callable[[ForkSource], ForkCut],
        *,
        title: str | None,
        session_type: SessionType,
        depth: int,
        extra: SessionExtra,
        narrowed_root: str | None = None,
        deriver_session_id: int | None = None,
        terminal_permission_mode: TerminalPermissionMode | None = None,
    ) -> SessionRecord:
        """在调用方的写事务里（调用方持工作区闸门）定切点、建目标 Session、复制切点之前的历史、写身份声明。

        分叉、带上下文的委派与按提议开出（``SessionProposalService``）共用，入口规则因此三者同一条：切点之前交出去的
        工作必须都已了结（``ForkSource.require_settled``，被挡时 ``FORK_TURN_UNSETTLED``）。

        ``cut`` 在来源上取切点与初始配置。切点在写事务内算：点击到提交之间并入的新输入不会切错位置。
        ``title`` 为 ``None`` 时按来源标题编号。``extra`` 带调用方的创建事实（派生调用、提议来源），复制来源与
        可写根在这里补上。``deriver_session_id`` 只有委派传（挂进派生子树，删除随父）；分叉不是派生。
        ``terminal_permission_mode`` 为 ``None`` 时取来源此刻的权限。
        """
        source = self._session.ensure_session(db, source_session_id)
        _require_forkable(source, session_type)
        queue = service_depends.get_session_message_queue()
        derived = tuple(self._session.list_by_deriver(source.id, db))
        fork_source = ForkSource(
            session=source,
            rows=self._session_context_crud.get(source_session_id, include_in_context=False, db=db),
            runs=self._turn.list_by_session_in_db(db, source.id),
            answered_in_queue=frozenset(
                call
                for message in queue.pending_nowait(source.id)
                for call in message.body.answered_calls()
            ),
            derived=derived,
            # 「没了结」只认 OutstandingWork 的口径；在写事务里读（工作区闸门已持有），点击到提交之间子会话
            # 再被唤醒属于低概率竞争，不另设防。
            open_derived=frozenset(c.id for c in derived if OutstandingWork.session_open(c.id)),
        )
        fork_cut = cut(fork_source)
        fork_source.require_settled(fork_cut)
        target = self._session.create(
            workspace_id=source.workspace_id,
            title=title or self._session.next_fork_title(source.workspace_id, source.title, db),
            session_type=session_type,
            deriver_session_id=deriver_session_id,
            extra=extra.model_copy(
                update={
                    "fork": SessionFork(
                        source_session_id=source.id,
                        source_title=source.title,
                        initial_launch=fork_cut.launch,
                    ),
                    # 侧栏树关系只给侧栏会话；委派在派生子树里，不进侧栏。
                    "sidebar_parent_session_id": source.id
                    if session_type in USER_FACING_SESSION_TYPES
                    else None,
                    # 可写根随上下文一起继承：上下文里写明了范围，事实要与它一致。
                    "writable_root": narrowed_root or source.extra.writable_root,
                }
            ),
            # 工具列表是请求前缀的一部分，改了就接不上源的缓存；限制由运行期准入执行。
            tool_surface=source.tool_surface.model_copy(deep=True),
            db=db,
            derivation_depth=depth,
            # 分支是独立会话：缺省取来源此刻的权限，之后各自切换（分叉不是派生）。
            terminal_permission_mode=terminal_permission_mode or source.terminal_permission_mode,
        )
        count = fork_source.copy_before(fork_cut, target, self._session_context_crud, db)
        # 身份声明与分支同一事务写入；通知不推进 Session，随分支第一次驱动并入（任务说明随后入队时拉起 actor）。
        queue.put(target.id, SessionMessage.of(fork_source.identity_notice(target, fork_cut)), db=db)
        log.info(
            "session_fork_copied",
            extra={
                "msg": "copied context before the cut",
                "data": {
                    "source_session_id": source.id,
                    "target_session_id": target.id,
                    "before_sequence": fork_cut.before_sequence,
                    "session_type": session_type,
                    "context_count": count,
                },
            },
        )
        return target

    def list_sessions_for_workspace(self, workspace_id: int) -> list[SessionRecord]:
        """列出某工作区下的用户会话（排除委派子会话）。

        委派子会话（``session_type='delegated'``）不进侧边栏对话列表，故本方法仅返回
        ``user`` 或 ``user_fork`` 的会话，按更新时间倒序。

        参数:
            workspace_id: 工作区标识。

        返回:
            该工作区下的用户会话记录列表（不含委派子会话）；无匹配时为空列表。

        异常:
            sqlalchemy.exc.SQLAlchemyError: 如果底层查询失败。

        副作用:
            无（仅读取）。
        """
        return self._session.list_by_workspace(workspace_id)

    async def delete_session_tree(
        self, session_id: int, *, with_children: bool = False
    ) -> frozenset[int]:
        """删除 Session 的用户用例：删除 = 停止 + 删除记录，停止在任何锁之外；返回实际删除的 Session id。

        经 :meth:`stop_then_delete` 先停下派生子树（沿 ``deriver_session_id`` 的委派子 Agent），再由
        :meth:`delete_session` 在一个事务里删除记录。
        侧栏树上的子会话（分叉、提议开出的）不在派生子树里，默认不随它删除、只改挂（见
        :meth:`delete_session_tree_in_db`）；``with_children`` 为真时把它们的全部后代当作额外的根一并停止和删除。
        后代只在开头收集一次，删除的就是停下的这批：停止之后才挂上来的照常改挂，不会删掉没停下的 Session。

        只删面向用户的会话：委派子 Agent 归派生方所有（删除随父），单独删掉会让派生方的看板与时间线
        指向一个不存在的会话。所以被删的委派子 Agent 的派生方总在同一批里，不需要通知谁。

        异常:
            KeyError: Session 不存在。
            SessionNotDeletableError: 目标是委派子 Agent。
            DeletionBusyError: workspace 正被其他结构性操作占用。
        """
        target = await asyncio.to_thread(self.get_session, session_id)
        if target.session_type not in USER_FACING_SESSION_TYPES:
            raise SessionNotDeletableError(session_id)
        child_ids = (
            await asyncio.to_thread(self.collect_sidebar_descendant_ids, session_id)
            if with_children
            else frozenset()
        )

        def collect() -> set[int]:
            session_ids: set[int] = set()
            for root_id in (session_id, *child_ids):
                session_ids |= self.collect_session_tree_ids(root_id)
            return session_ids

        return await self.stop_then_delete(
            collect, lambda: self.delete_session(session_id, child_ids)
        )

    async def stop_then_delete(
        self, collect: Callable[[], set[int]], delete: Callable[[], _T]
    ) -> _T:
        """删除一批 Session 的统一协议：在任何锁之外停下 ``collect()`` 给出的 Session，再执行 ``delete``。

        停止即墓碑（见 ``SessionRuntimeSpaceRegistry.stop``）；收集与停止反复到集合不再增长，覆盖父 Agent
        在停下前刚委派出的子 Session。``collect`` 与 ``delete`` 是同步函数，在工作线程里调用。``delete``
        没成功（闸门忙、写库失败）时为已停下的 Session 换上新 actor：Session 仍在，不能留着没有调度者。
        请求被取消时不回滚——工作线程里的删除可能照常提交，
        回滚会给已删除的 Session 拉起 actor。
        """
        stopped: set[int] = set()
        try:
            while True:
                session_ids = await asyncio.to_thread(collect)
                if session_ids <= stopped:
                    break
                await self._session_register.stop(session_ids - stopped)
                stopped |= session_ids
            return await asyncio.to_thread(delete)
        except Exception:
            self._session_register.restart_stopped(stopped)
            raise

    def existing_session_ids(self, session_ids: set[int]) -> set[int]:
        """``session_ids`` 中仍存在的 Session；id 自增不复用、删除不可逆，「已不存在」一经成立就不会变。"""
        return self._session.list_existing_ids(session_ids)

    def collect_sidebar_descendant_ids(self, session_id: int) -> frozenset[int]:
        """返回侧栏树上挂在 ``session_id`` 下的全部后代（分叉、提议开出的，及它们再挂的），不含自身。

        树关系记在 ``extra.sidebar_parent_session_id``（不是 ``deriver_session_id``），所以按工作区读出全部挂靠关系再
        从根向下展开。关系异常成环时，已访问的不重复展开。

        异常:
            KeyError: Session 不存在。
        """
        workspace_id = self._session.get(session_id).workspace_id
        children: dict[int, list[int]] = {}
        for child_id, parent_id in self._session.list_sidebar_parents(workspace_id).items():
            children.setdefault(parent_id, []).append(child_id)
        found: set[int] = set()
        pending = [session_id]
        while pending:
            for child_id in children.get(pending.pop(), []):
                if child_id != session_id and child_id not in found:
                    found.add(child_id)
                    pending.append(child_id)
        return frozenset(found)

    def delete_session(
        self, session_id: int, child_ids: frozenset[int] = frozenset()
    ) -> frozenset[int]:
        """原子删除会话树并级联清理其下全部子产物；调用方须已停下这棵树的 actor。

        删除前先校验会话存在（不存在则抛 ``KeyError``），再取得 workspace 闸门（与 fork、删除
        Run、删除 workspace 互斥）。不取各 Session 的闸门：它们只仲裁 actor 的调度轮次，actor 已在
        :meth:`delete_session_tree` 里停下。在单个 ``BEGIN IMMEDIATE`` 事务内按「子会话先于父会话」
        的后序清理每个会话自身及其产物，保证原子性（全删或全不删）。
        提交后卸载进程内 runtime space。Session 删除不负责
        删除图片附件，也不触发 workspace 附件孤儿 GC。删除是高风险操作，保留 start / complete
        审计日志。

        参数:
            session_id: 待删除的会话标识。
            child_ids: 一并删除的侧栏树后代（各自连同派生子树），由 :meth:`delete_session_tree` 停下。

        返回:
            实际删除的全部 Session id（含各棵派生子树）。

        异常:
            KeyError: 如果指定会话不存在。
            sqlalchemy.exc.SQLAlchemyError: 如果级联删除失败（事务回滚）。

        副作用:
            从 ``session_contexts`` / ``runs`` / ``sessions`` 表删除该会话树
            相关数据；提交后推送目录失效、清理已删会话遗留的
            运行期缓存并卸载进程内 runtime space。
        """

        session = self._session.get(session_id)
        try:
            with workspace_operations.operation(session.workspace_id, timeout=10):
                deleted = self._delete_session_after_operations(session_id, child_ids)
        except TimeoutError as exc:
            raise DeletionBusyError("session", session_id) from exc
        service_depends.get_session_feed().publish_catalog(
            session.workspace_id, session.session_type
        )
        log.info(
            "session_deleted",
            extra={
                "msg": "session deleted",
                "data": {
                    "session_id": session_id,
                    "child_ids": sorted(child_ids),
                    "deleted_sessions": len(deleted),
                },
            },
        )
        return deleted

    def _delete_session_after_operations(
        self, session_id: int, child_ids: frozenset[int] = frozenset()
    ) -> frozenset[int]:
        """在已持有 workspace 闸门时提交会话树删除。"""

        log.info(
            "session_delete_start",
            extra={
                "msg": "session delete started",
                "data": {"session_id": session_id, "child_ids": sorted(child_ids)},
            },
        )
        with begin_immediate(self._db_factory) as db:
            proposers = self._surviving_proposers(
                frozenset(
                    current_id
                    for root_id in (session_id, *child_ids)
                    for current_id in self._derivation_subtree_children_first(root_id, db=db)
                ),
                db,
            )
            deleted = self.delete_session_tree_in_db(session_id, db, child_ids=child_ids)
        self.finalize_deleted_session_spaces(deleted)
        # 提议方卡片的「已开始」投影自被开出一方的 ``started_by``：开出的会话删掉了，卡片要回到「开始」。
        for proposer_id in proposers:
            self._state.refresh_started_sessions(proposer_id)
        return deleted

    def _surviving_proposers(self, deleted: frozenset[int], db: DbSession) -> set[int]:
        """将被删的会话里由提议开出的，它们的提议方（自己不在删除之列的）。须在删除之前、同一事务里读。"""
        return {
            start.session_id
            for session_id in deleted
            if (start := self._session.ensure_session(db, session_id).extra.started_by) is not None
            and start.session_id not in deleted
        }

    def effective_terminal_mode(self, session_id: int) -> TerminalPermissionMode:
        """Agent 命令实际使用的终端权限：本会话与派生方链上的祖先中最严的那个，每条命令启动时现读。

        降权因此立即对整棵派生子树（委派的子 Agent）生效，不需要等它们静止；已启动的命令沿用启动时的
        策略。分叉不在派生树里，不受来源后来的切换影响。

        异常:
            KeyError: 会话不存在。
        """
        session = self.get_session(session_id)
        modes = {each.terminal_permission_mode for each in (session, *self._session.list_deriver_chain(session))}
        return "request_approval" if "request_approval" in modes else "full_access"

    @staticmethod
    def _sandbox_known_unsupported() -> SandboxCapability | None:
        """本机确定不支持沙箱时返回那份结论，否则（支持、还没探出、这次没结论）为 ``None``。

        新会话默认权限与切换拒绝共用这一条：不支持沙箱时落在请求批准等于每条终端命令都失败；没有确定结论时
        不降级。只看现状、不等探测，HTTP 路径里不跑子进程。
        """
        known = worker_sandbox.peek()
        return known if known is not None and known.status == "unsupported" else None

    @classmethod
    def _default_terminal_permission_mode(cls) -> TerminalPermissionMode:
        """新会话的终端权限：本机确定不支持沙箱时为完全访问权限，否则请求批准。"""
        return "full_access" if cls._sandbox_known_unsupported() else "request_approval"

    def set_terminal_permission_mode(self, session_id: int, mode: TerminalPermissionMode) -> None:
        """用户切换会话的终端权限：随时可切，下一条命令生效；快照随即投影新值。

        异常:
            KeyError: 会话不存在。
            SessionCommandConflictError: ``TERMINAL_SANDBOX_UNAVAILABLE``（本机确定不支持沙箱时不能选请求批准，
                否则之后每条终端命令都会失败）。
        """
        unsupported = self._sandbox_known_unsupported()
        if mode == "request_approval" and unsupported is not None:
            raise SessionCommandConflictError(
                "TERMINAL_SANDBOX_UNAVAILABLE", f"本机不支持终端沙箱：{unsupported.reason}"
            )
        self._session.set_terminal_permission_mode(session_id, mode)
        self._state.refresh_terminal_permission(session_id, mode)
        log.info(
            "session_terminal_permission_changed",
            extra={
                "msg": "会话终端权限已切换",
                "data": {"session_id": session_id, "mode": mode},
            },
        )

    def derivation_root_id(self, session_id: int) -> int:
        """派生树的根（委派子 Agent 的根是最初的面向用户的会话）。"""
        session = self.get_session(session_id)
        chain = self._session.list_deriver_chain(session)
        return chain[-1].id if chain else session.id

    def display_session_id(self, session_id: int) -> int:
        """这个会话的东西显示在哪个会话页上：它自己，或沿派生方链最近的面向用户的会话（子 Agent 没有界面）。

        异常:
            KeyError: 会话不存在。
            ValueError: 一路到根都没有面向用户的会话（数据损坏）。
        """
        session = self.get_session(session_id)
        for each in (session, *self._session.list_deriver_chain(session)):
            if each.session_type in USER_FACING_SESSION_TYPES:
                return each.id
        raise ValueError(f"会话 {session_id} 没有可显示的用户会话")

    def collect_session_tree_ids(self, root_session_id: int) -> set[int]:
        """根会话与它整棵派生子树的 id；删除前先停止这些 Session 的执行。"""

        return {root_session_id, *(s.id for s in self._session.list_derivation_tree(root_session_id))}

    def _derivation_subtree_children_first(self, root_session_id: int, db: DbSession) -> list[int]:
        """根会话与它的派生子树，子先于父（先序反过来）：``deriver_session_id`` 是即时检查的自引用外键，父行必须
        晚于全部子行删除。"""

        return [*(s.id for s in reversed(self._session.list_derivation_tree(root_session_id, db))), root_session_id]

    def delete_session_tree_in_db(
        self, root_session_id: int, db: DbSession, *, child_ids: frozenset[int] = frozenset()
    ) -> frozenset[int]:
        """按后序在同一事务删除派生子树，返回提交后需卸载的 Session 集合。

        派生子树沿 ``deriver_session_id``（委派子 Agent）级联删除：它们是被删 Agent 执行的
        一部分，提升到上一级会把子 Agent 交给没有创建它的 Agent（``child_agent_*`` 按
        ``deriver_session_id`` 授权、重启收尾按它回投结论）。侧栏树上的子会话（分叉、提议开出的）是独立对话，
        挂靠关系在 ``extra.sidebar_parent_session_id``、不在派生子树里：``child_ids`` 里的作为额外的根连同各自子树
        一起删，其余挂在被删会话下的改挂到被删根的上一级（根没有上一级时成为根），侧栏的树因此只少一层。
        它们之间没有外键，各棵子树内部仍按后序删除即可。
        """

        session_ids_postorder = [
            current_id
            for tree_root_id in (root_session_id, *sorted(child_ids))
            for current_id in self._derivation_subtree_children_first(tree_root_id, db=db)
        ]
        deleted = frozenset(session_ids_postorder)
        root = self._session.ensure_session(db, root_session_id)
        self._session.reparent_sidebar_children(root.workspace_id, deleted, _tree_parent(root, deleted), db)
        for current_id in session_ids_postorder:
            self._delete_single_session_in_db(current_id, db)
        return deleted

    def finalize_deleted_session_spaces(self, session_ids: frozenset[int]) -> None:
        """数据库提交后回收 Session 级资源（终端、浏览器标签、临时目录、后台结果、看板）与运行时空间，
        并经状态推送发布这批删除；回滚路径一概不碰。

        后台结果归 Session、比 Run 活得久，必须在这里撤销而不是指望删除前的停止：停止只在有执行者时
        撤销，空闲（Run 已完成、后台命令还在跑）或挂起（等后台结论）的 Session 没有执行者。撤销会
        终止后台命令，但不等它们退出（执行后端限时收尾）：占位行已随删除消失，不结算，这里还持着
        workspace 闸门。
        """
        from app.service.session.session_scratch import remove_session_scratch
        from app.tools.browser_runtime.tab_reclaim import drop_sessions as drop_browser_sessions
        from app.tools.tool_handler.terminal.command_results import command_results

        service_depends.get_terminal_session_service().delete_session_terminals(session_ids)
        # 浏览器标签页归宿主所有：发后即忘，丢了由链路连上时的对账补回收。
        drop_browser_sessions(session_ids)
        # 临时目录同样发后即忘：后台线程删除，残留由启动对账补回收（见 ``session_scratch``）。
        remove_session_scratch(session_ids)
        for session_id in session_ids:
            from app.core.tool.terminal_approval.terminal_approval_registry import (
                terminal_approvals,
            )
            from app.core.workflow.cancel.stop_cause import StopCause

            terminal_approvals.cancel_originated(session_id, StopCause.SESSION_DELETED)
            command_results.drop_session(session_id)
        self._unload_deleted_session_spaces(set(session_ids))
        # 前端经推送得知删除（不靠删除回包）：两条删除路径都在这里，传的是实际删除的全部 id。
        service_depends.get_session_feed().publish_removed(session_ids)

    def _unload_deleted_session_spaces(self, session_ids: set[int]) -> None:
        """清除已删除会话的进程内 runtime space 与 context 引用。"""

        for current_id in session_ids:
            try:
                self._session_register.mark_deleted(current_id)
                self._state.release_deleted_session(current_id)
                space = self._session_register.get(current_id)
                if space is None:
                    continue
                space.unload_context_manager()
                self._session_register.unload(current_id, expected_space=space)
            except Exception:
                log.exception(
                    "session_runtime_cleanup_failed",
                    extra={
                        "msg": "session runtime cleanup failed after committed deletion",
                        "data": {"session_id": current_id},
                    },
                )

    def _delete_single_session_in_db(self, session_id: int, db: DbSession) -> None:
        """在调用方事务内删除 Session 与全部子产物；外键级联删除未消费 message_queue。"""

        self._session.ensure_session(db, session_id)  # 存在性守卫
        run_ids = self._turn.collect_run_ids_by_session_ids(db, [session_id])

        self._session_context_crud.delete_by_session_ids([session_id], db)
        self._turn.delete_by_ids(run_ids, db)
        self._session.delete_by_ids([session_id], db)


def _tree_parent(session: SessionRecord, deleted: frozenset[int]) -> int | None:
    """被删根在侧栏树上的上一级（上一级也在删除集里时视为无）：挂在它下面的会话改挂到这里。"""
    parent = session.extra.sidebar_parent_session_id
    return parent if parent not in deleted else None


def _require_forkable(source: SessionRecord, target_type: SessionType) -> None:
    """只读会话不能复制成侧栏会话：子 Agent 的工具面、系统提示词都是按只读 Session 定的，复制成
    侧栏会话会得到身份与能力对不上的混合体（前端只读面本来就不给 fork 入口）。复制成只读会话（带上下文的
    委派）不受限：能力只会收窄。"""
    if (
        target_type in USER_FACING_SESSION_TYPES
        and source.session_type not in USER_FACING_SESSION_TYPES
    ):
        raise SessionForkConflictError(
            "FORK_SOURCE_UNSUPPORTED",
            "only sidebar conversations can be forked",
            retryable=False,
        )
