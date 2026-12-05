"""以 ``sessions`` 为主体的 CRUD 数据访问层。

职责边界：
- 负责：session 单表读写、``SessionModel``↔``SessionRecord`` 转换，以及按 Session 关联读取的事实
  （当前 Run 的状态、「等你操作」的调用数，见 ``get_status``）。
- 不负责：跨表级联（如删除 session 时清理 turn / run / trace，由 ``service/session/`` 编排）、
  业务规则校验、事务跨多表编排。

依赖约定：构造时通过 ``main_db_factory()`` 取得主库共享 db 工厂，因此必须在
``init_storage()`` 之后实例化；本类不创建、不释放引擎。
"""

from collections.abc import Collection
from typing import cast

from sqlalchemy import delete, func, select, update
from sqlalchemy.orm import Session as DbSession

from app.models.session.session_extra import SessionExtra
from app.models.session.session_kind import (
    USER_FACING_SESSION_TYPES,
    SessionType,
)
from app.models.session.session_record import SessionRecord
from app.models.session.session_status import SessionStatus
from app.models.session.session_tool_surface import SessionToolSurface
from app.models.terminal_permissions import TerminalPermissionMode
from app.storage.crud.session_context_crud import SessionContextCrud
from app.storage.model.run_model import RunModel
from app.storage.model.session_context_model import SessionContextModel
from app.storage.model.session_model import SessionModel
from app.storage.store_engines import main_db_factory
from app.common.datetime_utils import to_text, utc_now


class SessionCrud:
    """``sessions`` 表的 CRUD。

    不承担跨表编排与业务规则；所有方法通过共享的主库 db 工厂访问数据库。
    """

    # 结果是否已读存在 extra 里（``SessionExtra.result_unread``），按 JSON 路径读写，不整体反序列化。
    _RESULT_UNREAD = func.json_extract(SessionModel.extra, "$.result_unread")
    _RECALLED_THROUGH = func.json_extract(SessionModel.extra, "$.recalled_through_run_id")
    _CURRENT_RUN_STATUS = select(
        SessionModel.id, RunModel.status, _RESULT_UNREAD.label("unread")
    ).outerjoin(RunModel, SessionModel.current_run_id == RunModel.id)
    # 部分索引只收录 pending 行：整表对账只读当下在等的那几行。
    _AWAITING_COUNTS = (
        select(SessionContextModel.session_id, func.count())
        .where(SessionContextCrud.awaiting_user())
        .group_by(SessionContextModel.session_id)
    )

    def __init__(self) -> None:
        """绑定主库共享 db 工厂。

        参数:
            无。

        返回:
            无。

        异常:
            RuntimeError: 如果 ``init_storage`` 尚未调用（主库 db 工厂不可用）。

        副作用:
            无（仅复用已初始化的主库 db 工厂，不创建 / 释放引擎）。
        """
        self._db_factory = main_db_factory()

    def ensure_session(self, db: DbSession, session_id: int) -> SessionRecord:
        session: SessionModel | None = db.get(SessionModel, session_id)
        if session is None:
            raise KeyError(session_id)
        return SessionRecord.from_model(session)

    def create(
            self,
            workspace_id: int,
            title: str,
            session_type: SessionType = SessionType.USER,
            deriver_session_id: int | None = None,
            db: DbSession | None = None,
            extra: SessionExtra | None = None,
            tool_surface: SessionToolSurface | None = None,
            derivation_depth: int = 0,
            terminal_permission_mode: TerminalPermissionMode = "request_approval",
    ) -> SessionRecord:
        """新建一条 session 记录并落库。

        主键 ``id`` 由存储引擎自增分配，``created_at`` / ``updated_at`` 由本方法以当前 UTC 时间
        统一填充。子 Session（委派）只经 ``deriver_session_id`` 挂到父 Session，不记录发起它的
        父 Run：子 Session 会被父 Agent 在后续多个 Run 中复用，创建时的 Run 无法代表归属。Agent
        身份不落在 Session 上，随入队输入在建 Run 时固化到 Run。

        参数:
            workspace_id: 所属工作区标识（整数 id）。
            title: 会话标题。
            session_type: SessionType 枚举，缺省为 ``SessionType.USER``。
            deriver_session_id: 父会话标识（整数 id），子 Session 必填，用户会话为 None。
            db: 可选的外部 SQLAlchemy 会话。传入时在本方法内复用该事务（调用方负责提交）；
                为 None 时由本方法自开事务并自动提交。
            extra: Session 扩展 JSON（如 fork 来源、派生调用）。
            tool_surface: 创建时固化的工具面。
            derivation_depth: 派生深度；由派生方按 ``core.orchestration.derivation.Derivation.child_depth``
                算出，用户新建与用户 fork 为 0。

        返回:
            落库成功的 ``SessionRecord``（含自增分配的 id 与填充的创建 / 更新时间）。

        异常:
            sqlalchemy.exc.IntegrityError: 如果违反外键约束。
            sqlalchemy.exc.SQLAlchemyError: 如果写入失败。

        副作用:
            向 ``sessions`` 表插入一行；当 ``db`` 为 None 时由本方法提交事务。
        """
        if db is None:
            with self._db_factory.begin() as db:
                return self._build_and_flush(
                    db,
                    workspace_id,
                    title,
                    session_type,
                    deriver_session_id,
                    extra,
                    tool_surface,
                    derivation_depth,
                    terminal_permission_mode,
                )
        return self._build_and_flush(
            db,
            workspace_id,
            title,
            session_type,
            deriver_session_id,
            extra,
            tool_surface,
            derivation_depth,
            terminal_permission_mode,
        )

    def _build_and_flush(
            self,
            db: DbSession,
            workspace_id: int,
            title: str,
            session_type: SessionType,
            deriver_session_id: int | None,
            extra: SessionExtra | None,
            tool_surface: SessionToolSurface | None = None,
            derivation_depth: int = 0,
            terminal_permission_mode: TerminalPermissionMode = "request_approval",
    ) -> SessionRecord:
        """在给定会话中构造并 flush 一条 session 记录。

        参数:
            db: 目标 SQLAlchemy 会话（已开启的事务）。
            workspace_id: 所属工作区标识。
            title: 会话标题。
            session_type: 会话类型。
            deriver_session_id: 委派父会话标识。

        返回:
            已 flush 的 ``SessionRecord``。

        异常:
            sqlalchemy.exc.SQLAlchemyError: 写入失败。

        副作用:
            在当前事务中插入一行会话；事务提交由调用方或 ``create`` 决定。
        """
        model = SessionModel(
            workspace_id=workspace_id,
            title=title,
            session_type=session_type,
            deriver_session_id=deriver_session_id,
            extra=(extra or SessionExtra()).model_dump(mode="json"),
            tool_surface=(tool_surface or SessionToolSurface()).model_dump(mode="json"),
            current_run_id=None,
            derivation_depth=derivation_depth,
            terminal_permission_mode=terminal_permission_mode,
        )
        db.add(model)
        db.flush()
        return SessionRecord.from_model(model)

    def next_fork_title(self, workspace_id: int, base_title: str, db: DbSession) -> str:
        """在外部事务中生成当前工作区内可读的 fork 标题。"""

        titles = set(
            db.scalars(
                select(SessionModel.title).where(SessionModel.workspace_id == workspace_id)
            ).all()
        )
        suffix = 1
        candidate = f"{base_title} {suffix}"
        while candidate in titles:
            suffix += 1
            candidate = f"{base_title} {suffix}"
        return candidate

    def list_sidebar_parents(self, workspace_id: int) -> dict[int, int]:
        """返回工作区内侧栏树的挂靠关系（会话 id → 上一级 id）；没有上一级的不在其中。"""

        with self._db_factory() as db:
            rows = db.execute(
                select(SessionModel.id, SessionModel.extra).where(
                    SessionModel.workspace_id == workspace_id,
                    SessionModel.session_type.in_(USER_FACING_SESSION_TYPES),
                )
            ).all()
        parents: dict[int, int] = {}
        for row_id, raw_extra in rows:
            parent = SessionExtra.model_validate(raw_extra).sidebar_parent_session_id
            if parent is not None:
                parents[row_id] = parent
        return parents

    def reparent_sidebar_children(
        self,
        workspace_id: int,
        parent_ids: frozenset[int],
        new_parent_id: int | None,
        db: DbSession,
    ) -> int:
        """在外部事务中把挂在 ``parent_ids`` 下的侧栏会话改挂到 ``new_parent_id``，返回改动行数。

        挂靠关系记在 ``extra.sidebar_parent_session_id``（不是 ``deriver_session_id``，后者只承载派生关系）。
        ``new_parent_id`` 为 ``None`` 时去掉上一级，侧栏把它当作根。``parent_ids`` 自身不改：它们随后
        被删除。刻意不刷新 ``updated_at``：侧栏按它排序，重挂不是对话活动。
        """

        rows = db.execute(
            select(SessionModel.id, SessionModel.extra).where(
                SessionModel.workspace_id == workspace_id,
                SessionModel.session_type.in_(USER_FACING_SESSION_TYPES),
                SessionModel.id.not_in(parent_ids),
            )
        ).all()
        moved = 0
        for row_id, raw_extra in rows:
            extra = SessionExtra.model_validate(raw_extra)
            if extra.sidebar_parent_session_id not in parent_ids:
                continue
            updated = extra.model_copy(update={"sidebar_parent_session_id": new_parent_id})
            db.execute(
                update(SessionModel)
                .where(SessionModel.id == row_id)
                .values(extra=updated.model_dump(mode="json"),
                        updated_at=SessionModel.updated_at)
            )
            moved += 1
        return moved

    def list_by_deriver(self, deriver_session_id: int, db: DbSession | None = None) -> list[SessionRecord]:
        """``deriver_session_id`` 直接派生的 Session，按创建先后；只看一层，整棵派生树见
        :meth:`list_derivation_tree`。"""
        return self.list_by_derivers([deriver_session_id], db)[deriver_session_id]

    def list_started_by(self, proposer_id: int, db: DbSession | None = None) -> list[SessionRecord]:
        """由 ``proposer_id`` 的提议开出的 Session（``SessionExtra.started_by``），按创建先后。"""
        stmt = (
            select(SessionModel)
            .where(func.json_extract(SessionModel.extra, "$.started_by.session_id") == proposer_id)
            .order_by(SessionModel.created_at.asc(), SessionModel.id.asc())
        )
        if db is not None:
            return [SessionRecord.from_model(row) for row in db.scalars(stmt).all()]
        with self._db_factory() as db:
            return [SessionRecord.from_model(row) for row in db.scalars(stmt).all()]

    # ── 派生树：派生关系（``deriver_session_id``）的全部读法只在这里，调用方不自己逐层查 ──

    def list_derivation_tree(self, session_id: int, db: DbSession | None = None) -> list[SessionRecord]:
        """该 Session 派生树里的全部 Session（不含自己），先序：每个 Session 紧跟在它的派生方之后，同一派生方的按
        id（创建先后）。反过来就是「子先于父」，删除按它（自引用外键要求父行晚于子行删除）。逐层一次批量查询，层数
        受派生深度上限约束；Session 不存在时返回空列表（存在性由调用方的契约决定）。传入 ``db`` 时在调用方事务里读。"""

        children: dict[int, list[SessionRecord]] = {}
        level = [session_id]
        while level:
            grouped = self.list_by_derivers(level, db)
            children.update(grouped)
            level = [child.id for kids in grouped.values() for child in kids]

        def walk(parent_id: int) -> list[SessionRecord]:
            tree: list[SessionRecord] = []
            for child in sorted(children.get(parent_id, []), key=lambda s: s.id):
                tree.append(child)
                tree.extend(walk(child.id))
            return tree

        return walk(session_id)

    def list_deriver_chain(self, session: SessionRecord) -> list[SessionRecord]:
        """``session`` 的派生方链：派生方、派生方的派生方……由近到远，不含自己。派生方随派生子树一起删除；
        ``session`` 是删除前读到的旧记录时，链在被删处断开。"""

        chain: list[SessionRecord] = []
        deriver_id = session.deriver_session_id
        while deriver_id is not None:
            try:
                deriver = self.get(deriver_id)
            except KeyError:
                break
            chain.append(deriver)
            deriver_id = deriver.deriver_session_id
        return chain

    def list_by_derivers(
        self, deriver_session_ids: list[int], db: DbSession | None = None
    ) -> dict[int, list[SessionRecord]]:
        """批量读取一组会话各自直接派生的 Session，按创建先后；每个给出的 id 都有键。只有派生类型有派生方
        （``SessionRecord.from_model`` 校验），所以不再按类型过滤。"""

        grouped: dict[int, list[SessionRecord]] = {session_id: [] for session_id in deriver_session_ids}
        if not deriver_session_ids:
            return grouped
        stmt = (
            select(SessionModel)
            .where(SessionModel.deriver_session_id.in_(deriver_session_ids))
            .order_by(SessionModel.created_at.asc(), SessionModel.id.asc())
        )
        if db is not None:
            rows = db.scalars(stmt).all()
        else:
            with self._db_factory() as own:
                rows = own.scalars(stmt).all()
        for row in rows:
            grouped[cast(int, row.deriver_session_id)].append(SessionRecord.from_model(row))
        return grouped

    def get(self, session_id: int) -> SessionRecord:
        """按标识返回单个 session。

        参数:
            session_id: 会话标识（整数 id）。

        返回:
            匹配的 ``SessionRecord``。

        异常:
            KeyError: 如果指定 session 不存在。
            sqlalchemy.exc.SQLAlchemyError: 如果查询失败。

        副作用:
            打开一次主库只读 db。
        """
        with self._db_factory() as db:
            row: SessionModel | None = db.get(SessionModel, session_id)
        if row is None:
            raise KeyError(session_id)
        return SessionRecord.from_model(row)

    def get_status(self, session_id: int) -> SessionStatus:
        """单个 Session 的状态；几项在同一个读事务里读，避免指针、状态与等待数来自不同读取时刻。

        异常:
            KeyError: Session 不存在。
        """
        with self._db_factory() as db:
            row = db.execute(
                self._CURRENT_RUN_STATUS.where(SessionModel.id == session_id)
            ).one_or_none()
            if row is None:
                raise KeyError(session_id)
            awaiting = db.execute(
                self._AWAITING_COUNTS.where(SessionContextModel.session_id == session_id)
            ).one_or_none()
        return SessionStatus(row.status, awaiting[1] if awaiting else 0, 0, bool(row.unread))

    def list_statuses(self) -> dict[int, SessionStatus]:
        """全部现存 Session（含委派子会话与没有 Run 的会话：外连接 Run）的状态，供状态推送的整表帧与周期对账；
        同一个读事务。前端按整表对账 Session 是否存在，所以不得按类型或有无 Run 过滤。"""
        with self._db_factory() as db:
            executions = db.execute(self._CURRENT_RUN_STATUS).tuples().all()
            awaiting = dict(db.execute(self._AWAITING_COUNTS).tuples().all())
        return {
            session_id: SessionStatus(status, awaiting.get(session_id, 0), 0, bool(unread))
            for session_id, status, unread in executions
        }

    def set_result_unread(self, session_id: int, unread: bool) -> bool:
        """改写 ``SessionExtra.result_unread``，返回是否真的变了（没变不写库，调用方据此决定要不要推送）。

        按 JSON 路径原地改写，不读出 extra 再整体写回：落定点与已读命令可能和改挂 fork 来源同时写 extra。
        不刷新 ``updated_at``（同标题：侧栏按它排序）。extra 由 ``create`` 恒写为对象，不会是 NULL。

        异常:
            KeyError: Session 不存在。
        """
        with self._db_factory.begin() as db:
            result = db.execute(
                update(SessionModel)
                .where(
                    SessionModel.id == session_id,
                    func.coalesce(self._RESULT_UNREAD, 0) != int(unread),
                )
                .values(
                    extra=func.json_set(
                        SessionModel.extra, "$.result_unread", func.json("true" if unread else "false")
                    ),
                    updated_at=SessionModel.updated_at,
                )
            )
            if result.rowcount:
                return True
            if db.scalar(select(SessionModel.id).where(SessionModel.id == session_id)) is None:
                raise KeyError(session_id)
            return False

    def mark_recalled(self, session_ids: Collection[int], db: DbSession) -> None:
        """在调用方事务内把这些 Session 的 ``SessionExtra.recalled_through_run_id`` 一次记为各自此刻的当前 Run。

        一条 UPDATE 直接取各行的 ``current_run_id`` 列，不先读再写：读写之间开出的新 Run 不会漏记，整批同时生效。
        还没有 Run 的不写；只能传 Agent 派生的 Session（调用方 ``SessionRecall.mark_cutoff`` 保证）。
        """
        db.execute(
            update(SessionModel)
            .where(
                SessionModel.id.in_(list(session_ids)),
                SessionModel.current_run_id.is_not(None),
            )
            .values(
                extra=func.json_set(
                    SessionModel.extra, "$.recalled_through_run_id", SessionModel.current_run_id
                ),
                updated_at=SessionModel.updated_at,
            )
        )

    def recalled_through(self, session_id: int, db: DbSession) -> int | None:
        """读收回截止（见 :meth:`mark_recalled`）；在调用方事务里读，判定与随后的写入同一笔提交。"""
        return db.scalar(select(self._RECALLED_THROUGH).where(SessionModel.id == session_id))

    def set_current_run_id(
            self,
            session_id: int,
            run_id: int,
            db: DbSession | None = None,
    ) -> SessionRecord:
        """在同一事务中更新 Session 当前 Run 引用。"""

        values: dict[str, object] = {
            "current_run_id": run_id,
            "updated_at": to_text(utc_now()),
        }
        statement = (
            update(SessionModel)
            .where(SessionModel.id == session_id)
            .values(**values)
        )
        if db is not None:
            result = db.execute(statement)
            if not result.rowcount:
                raise KeyError(session_id)
            db.flush()
            row: SessionModel | None = db.get(SessionModel, session_id)
            assert row is not None
            return SessionRecord.from_model(row)
        with self._db_factory.begin() as owned_db:
            result = owned_db.execute(statement)
            if not result.rowcount:
                raise KeyError(session_id)
        return self.get(session_id)

    def set_terminal_permission_mode(self, session_id: int, mode: TerminalPermissionMode) -> None:
        """改写会话的终端权限；不刷新 ``updated_at``（同标题：侧栏按它排序）。

        异常:
            KeyError: Session 不存在。
        """
        with self._db_factory.begin() as db:
            result = db.execute(
                update(SessionModel)
                .where(SessionModel.id == session_id)
                .values(terminal_permission_mode=mode, updated_at=SessionModel.updated_at)
            )
            if not result.rowcount:
                raise KeyError(session_id)

    def update_title(self, session_id: int, title: str) -> bool:
        """改写 Session 标题，返回是否真的变了；刻意不刷新 ``updated_at``：侧栏按它排序，改名不该让对话换位置。

        标题与原值相同时不写库（标题支线常生成与兜底标题相同的结果），调用方据返回值决定要不要通知。

        异常:
            KeyError: Session 不存在（含已被删除）。
        """

        with self._db_factory.begin() as db:
            current = db.scalar(select(SessionModel.title).where(SessionModel.id == session_id))
            if current is None:
                raise KeyError(session_id)
            if current == title:
                return False
            # 显式把 updated_at 写回原值：基类的 onupdate 对 Core update 同样生效。
            db.execute(
                update(SessionModel)
                .where(SessionModel.id == session_id)
                .values(title=title, updated_at=SessionModel.updated_at)
            )
            return True

    def list_by_workspace(self, workspace_id: int) -> list[SessionRecord]:
        """侧栏会话（``USER_FACING_SESSION_TYPES``），按更新时间倒序；委派子会话不在侧栏。"""
        stmt = (
            select(SessionModel)
            .where(
                SessionModel.workspace_id == workspace_id,
                SessionModel.session_type.in_(USER_FACING_SESSION_TYPES),
            )
            .order_by(SessionModel.updated_at.desc(), SessionModel.id.desc())
        )
        with self._db_factory() as db:
            return [SessionRecord.from_model(row) for row in db.scalars(stmt).all()]

    def list_existing_ids(self, session_ids: set[int]) -> set[int]:
        """``session_ids`` 中仍存在的那些（只查 ``id`` 列，打开一次只读 db）。"""
        stmt = select(SessionModel.id).where(SessionModel.id.in_(session_ids))
        with self._db_factory() as db:
            return set(db.scalars(stmt).all())

    def list_ids_by_workspace(self, workspace_id: int, db: DbSession | None = None) -> list[int]:
        """仅返回某工作区下全部 session 的整数 id 列表。

        本方法只查 ``id`` 一列，用于跨表级联删除等只需 id
        的场景，避免整行读取。

        参数:
            workspace_id: 工作区标识（整数 id）。
            db: 可选的调用方事务 db；传入时复用当前事务，不自行提交。

        返回:
            该工作区的 session id 列表；无匹配时为空列表。

        异常:
            sqlalchemy.exc.SQLAlchemyError: 如果查询失败。

        副作用:
            打开一次主库只读 db。
        """
        stmt = select(SessionModel.id).where(SessionModel.workspace_id == workspace_id)
        if db is not None:
            return list(db.scalars(stmt).all())
        with self._db_factory() as owned_db:
            return list(owned_db.scalars(stmt).all())

    def list_ids_with_current_run_status(
            self, status: str, db: DbSession | None = None
    ) -> list[int]:
        """返回当前 Run 处于 ``status`` 的 session id；启动时找出挂起中、需要 actor 等唤醒的 Session。"""
        stmt = (
            select(SessionModel.id)
            .join(RunModel, RunModel.id == SessionModel.current_run_id)
            .where(RunModel.status == status)
        )
        if db is not None:
            return list(db.scalars(stmt).all())
        with self._db_factory() as owned_db:
            return list(owned_db.scalars(stmt).all())

    def list_root_ids_by_workspace(
            self, workspace_id: int, db: DbSession | None = None
    ) -> list[int]:
        """返回某工作区下「主会话」（``deriver_session_id`` 为 NULL）的整数 id 列表。

        主会话对应于用户会话 / fork 会话等根节点，其下通过 ``deriver_session_id`` 自引用挂接
        委派子会话。级联删除工作区时只需删除这些根会话，``SessionService.delete_session`` 会沿
        ``deriver_session_id`` 递归清理整棵子树（含委派子会话），从而覆盖工作区内全部 session。

        参数:
            workspace_id: 工作区标识（整数 id）。
            db: 可选的调用方事务 db；传入时复用当前事务，不自行提交。

        返回:
            该工作区下根会话（``deriver_session_id IS NULL``）的 id 列表；无匹配时为空列表。

        异常:
            sqlalchemy.exc.SQLAlchemyError: 如果查询失败。

        副作用:
            打开一次主库只读 db。
        """

        stmt = select(SessionModel.id).where(
            SessionModel.workspace_id == workspace_id,
            SessionModel.deriver_session_id.is_(None),
        )
        if db is not None:
            return list(db.scalars(stmt).all())
        with self._db_factory() as owned_db:
            return list(owned_db.scalars(stmt).all())

    def delete_by_ids(self, session_ids: list[int], db: DbSession | None = None) -> None:
        """按标识批量删除 session。

        参数:
            session_ids: 待删除的 session 整数 id 列表。
            db: 可选外部事务 db；传入时复用该事务不自行提交，为 None 时
                自开事务并自动提交。

        返回:
            无。

        异常:
            sqlalchemy.exc.SQLAlchemyError: 如果删除失败。

        副作用:
            从 ``sessions`` 表删除匹配的行。仅删除 session 自身，不级联清理 turn / run / trace
            （级联由上层 service 编排）；session_ids 为空或对应行不存在时静默无操作。
        """

        if not session_ids:
            return
        if db is not None:
            db.execute(delete(SessionModel).where(SessionModel.id.in_(session_ids)))
            return
        with self._db_factory.begin() as db:
            db.execute(delete(SessionModel).where(SessionModel.id.in_(session_ids)))
