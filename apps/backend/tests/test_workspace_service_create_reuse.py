"""针对 ``WorkspaceService.create_workspace`` 的「复用或创建」语义的单元测试。

覆盖：同路径复用、跨平台大小写不敏感复用、新建分支、.cosir 元数据初始化（含降级）、
非法 root_path 校验，以及同类的 list/get/未开始会话的取或建/delete 等配套行为以达成覆盖率。
测试彼此独立，均依赖 ``storage`` fixture 隔离数据库。
"""

import shutil
from pathlib import Path

import pytest
from sqlalchemy import func, select

from app.common.datetime_utils import utc_now
from app.common.path import system_cosir as paths
from app.models.session.session_kind import SessionType
from app.models.session.session_record import SessionRecord
from app.service.depends import (
    close_service_dependencies,
    get_run_crud,
    get_session_crud,
    get_workspace_crud,
    get_workspace_service,
)
from app.service.workspace.workspace_service import WorkspaceRootRejectedError
from app.session_runtime.session_runtime_space_registry import session_runtime_spaces
from app.storage.model.workspace_model import WorkspaceModel
from app.storage.store_engines import init_storage, main_db_factory
from tests.platform_marks import cross_platform


@pytest.fixture
def storage(tmp_path: Path, install_process_singletons):
    """为创建/复用测试提供隔离的主库和 checkpoint 路径（复用既有模式）。

    创建 session 与删除 workspace 会读 agent 目录与工具系统（未装配即 ``RuntimeError``）；单例必须在
    主库初始化之后安装。
    """

    close_service_dependencies()
    db_dir = tmp_path / "storage"
    db_dir.mkdir()
    paths.override(
        DATABASE_FILE=db_dir / "app.sqlite3",
        LOG_DIR=db_dir / "logs",
    )
    init_storage()
    install_process_singletons()
    session_runtime_spaces.close()
    yield
    session_runtime_spaces.close()
    close_service_dependencies()
    paths.reset()


def _count() -> int:
    """统计 workspaces 表当前行数。"""
    with main_db_factory()() as db:
        return int(db.scalar(select(func.count()).select_from(WorkspaceModel)) or 0)


def _make_dir(tmp_path: Path, name: str) -> Path:
    """在 tmp_path 下创建一个空目录并返回其路径。"""
    directory = tmp_path / name
    directory.mkdir()
    return directory


# ---------------------------------------------------------------------------
# 1. 复用返回同一条记录
# ---------------------------------------------------------------------------
def test_reuse_returns_same_record(storage, tmp_path) -> None:
    # 目的：验证同路径二次 create 命中复用、保留既有 name、不重复插入。
    # 潜在缺陷：重复插入或覆盖 name。
    service = get_workspace_service()
    root = _make_dir(tmp_path, "ws_reuse")

    first = service.create_workspace("first", str(root))
    second = service.create_workspace("second", str(root))

    assert second.id == first.id
    assert second.name == "first"
    assert _count() == 1


def test_create_prepares_cosir_skill_directory_but_not_the_shared_one(storage, tmp_path) -> None:
    # 目的：专属 Skill 目录随工作区建好，用户知道往哪放；共享 .agents/skills 归其他工具，不往仓库里塞空目录。
    root = _make_dir(tmp_path, "ws_skills")

    get_workspace_service().create_workspace("skills", str(root))

    assert (root / ".cosir" / "skills").is_dir()
    assert not (root / ".agents").exists()


# ---------------------------------------------------------------------------
# 2. 新路径新建
# ---------------------------------------------------------------------------
def test_new_path_creates_new_record(storage, tmp_path) -> None:
    # 目的：验证不同路径 create 得到新 id 且 DB 行数 +1。潜在缺陷：误判为复用或计数错误。
    service = get_workspace_service()
    root_a = _make_dir(tmp_path, "ws_a")
    root_b = _make_dir(tmp_path, "ws_b")

    first = service.create_workspace("a", str(root_a))
    assert _count() == 1

    second = service.create_workspace("b", str(root_b))
    assert second.id != first.id
    assert _count() == 2


# ---------------------------------------------------------------------------
# 3. 跨平台大小写不敏感复用
# ---------------------------------------------------------------------------
@cross_platform  # 按磁盘是否区分大小写分支：macOS / Windows 上才走复用那一支
def test_case_insensitive_reuse(storage, tmp_path) -> None:
    # 目的：验证大小写不同但解析后等价的路径在大小写不敏感 FS 上命中复用。潜在缺陷：漏判等价路径。
    service = get_workspace_service()
    project = _make_dir(tmp_path, "Project")

    # 探测文件系统是否大小写不敏感：创建 "Project" 后 "project" 是否存在。
    if not (tmp_path / "project").exists():
        pytest.skip("filesystem is case-sensitive; skipping case-insensitive reuse check")

    first = service.create_workspace("first", str(project))
    second = service.create_workspace("second", str(tmp_path / "project"))

    assert second.id == first.id
    assert second.name == "first"
    assert _count() == 1


@cross_platform  # 按磁盘是否区分大小写分支：macOS / Windows 上才走复用那一支
def test_registration_stores_disk_spelling(storage, tmp_path) -> None:
    """以大小写变体登记，存下的是磁盘上的写法（规范路径）。

    曾经存保留输入写法的 ``resolve()``，文件浏览器按句柄取真实路径比对，于是每个文件都 403。
    """
    service = get_workspace_service()
    _make_dir(tmp_path, "Project")
    if not (tmp_path / "project").exists():
        pytest.skip("filesystem is case-sensitive")

    record = service.create_workspace("p", str(tmp_path / "PROJECT"))

    assert Path(record.root_path).name == "Project"


def test_disk_without_file_identities_is_rejected(storage, tmp_path, monkeypatch) -> None:
    """磁盘不提供文件号时添加即拒绝，原因写给用户看，不留到之后读写时才失败。"""
    from app.common.path.file_identity import FileIdentity

    project = _make_dir(tmp_path, "project")
    monkeypatch.setattr(FileIdentity, "of", classmethod(lambda cls, path: cls(1, 0)))

    from app.service.workspace.workspace_service import WorkspaceRootRejectedError

    with pytest.raises(WorkspaceRootRejectedError) as rejected:
        get_workspace_service().create_workspace("p", str(project))
    assert rejected.value.code == "WORKSPACE_ROOT_INVALID"
    assert "本机磁盘" in rejected.value.message
    assert _count() == 0


# ---------------------------------------------------------------------------
# 4. 新建分支创建 .cosir
# ---------------------------------------------------------------------------
def test_new_branch_creates_cosir_dirs(storage, tmp_path) -> None:
    # 目的：验证新建分支在根目录生成 .cosir 与其下的 agents / skills 目录；图片附件在系统级附件库，
    # 不再在工作区建 Attachment。潜在缺陷：目录未创建，或又往用户仓库里写附件目录。
    service = get_workspace_service()
    root = _make_dir(tmp_path, "ws_cosir")

    service.create_workspace("ws", str(root))

    cosir = root / ".cosir"
    assert cosir.is_dir()
    assert (cosir / "agents").is_dir() and (cosir / "skills").is_dir()
    assert not (cosir / "Attachment").exists()


# ---------------------------------------------------------------------------
# 5. 复用分支重建缺失的 .cosir
# ---------------------------------------------------------------------------
def test_reuse_branch_rebuilds_missing_cosir(storage, tmp_path) -> None:
    # 目的：验证复用分支在 .cosir 被删后仍会重建并复用同一条记录。
    # 潜在缺陷：复用分支忽略 .cosir 重建。
    service = get_workspace_service()
    root = _make_dir(tmp_path, "ws_missing_cosir")

    first = service.create_workspace("ws", str(root))
    shutil.rmtree(root / ".cosir")
    assert not (root / ".cosir").exists()

    second = service.create_workspace("other", str(root))

    assert second.id == first.id
    assert (root / ".cosir").is_dir()
    assert (root / ".cosir" / "skills").is_dir()
    assert _count() == 1


# ---------------------------------------------------------------------------
# 6. .cosir 初始化失败降级
# ---------------------------------------------------------------------------
def test_cosir_init_failure_downgrades(storage, tmp_path) -> None:
    # 目的：验证 .cosir 已被同名文件占位导致 mkdir 失败时仍返回 record
    # 且不抛错、不重复插入。潜在缺陷：向上抛异常。
    service = get_workspace_service()
    root = _make_dir(tmp_path, "ws_cosir_file")
    (root / ".cosir").write_text("x")  # 同名文件占位

    record = service.create_workspace("ws", str(root))

    assert record is not None
    assert record.id > 0
    assert _count() == 1


# ---------------------------------------------------------------------------
# 7. 非法 root_path 被拒
# ---------------------------------------------------------------------------
def test_invalid_root_path_is_rejected(storage, tmp_path) -> None:
    # 目的：验证相对路径 / 不存在目录 / 已存在文件三种非法 root_path 均被拒
    # （WorkspaceRootRejectedError）。潜在缺陷：校验缺失或类型不符。
    service = get_workspace_service()

    # (a) 相对路径
    with pytest.raises(WorkspaceRootRejectedError):
        service.create_workspace("a", "relative/path")

    # (b) 不存在的目录
    with pytest.raises(WorkspaceRootRejectedError):
        service.create_workspace("b", str(tmp_path / "does_not_exist"))

    # (c) 已存在的文件路径（非目录）
    a_file = tmp_path / "afile.txt"
    a_file.write_text("x")
    with pytest.raises(WorkspaceRootRejectedError):
        service.create_workspace("c", str(a_file))


# ---------------------------------------------------------------------------
# 配套用例：覆盖 WorkspaceService 其余行为以满足覆盖率
# ---------------------------------------------------------------------------
def test_name_whitespace_falls_back_to_dir_name(storage, tmp_path) -> None:
    # 目的：验证新建分支 name 为空白时回退为根目录名。潜在缺陷：空白 name 被原样写入或抛错。
    service = get_workspace_service()
    root = _make_dir(tmp_path, "ws_fallback")

    record = service.create_workspace("   ", str(root))

    assert record.name == "ws_fallback"
    assert _count() == 1


def test_get_workspace_returns_record(storage, tmp_path) -> None:
    # 目的：验证 get_workspace 按 id 返回既有记录。潜在缺陷：返回错误记录或抛错。
    service = get_workspace_service()
    root = _make_dir(tmp_path, "ws_get")

    created = service.create_workspace("ws", str(root))
    fetched = service.get_workspace(created.id)

    assert fetched.id == created.id
    assert fetched.name == "ws"
    assert fetched.root_path == created.root_path


def test_get_workspace_missing_raises_keyerror(storage, tmp_path) -> None:
    # 目的：验证 get_workspace 对不存在 id 抛 KeyError。潜在缺陷：返回 None 或错误异常类型。
    service = get_workspace_service()

    with pytest.raises(KeyError):
        service.get_workspace(987654)


def test_list_workspaces(storage, tmp_path) -> None:
    # 目的：验证 list_workspaces 返回全部已创建工作区。潜在缺陷：遗漏记录或返回顺序/类型错误。
    service = get_workspace_service()
    root_a = _make_dir(tmp_path, "ws_list_a")
    root_b = _make_dir(tmp_path, "ws_list_b")

    service.create_workspace("a", str(root_a))
    service.create_workspace("b", str(root_b))

    workspaces = service.list_workspaces()
    assert len(workspaces) == 2
    names = {ws.name for ws in workspaces}
    assert names == {"a", "b"}


def test_unstarted_session_is_reused_until_its_first_run(storage, tmp_path) -> None:
    # 每个工作区至多一个未开始的会话：反复取拿到同一个；它有了 Run 之后再取才建下一个。
    service = get_workspace_service()
    root = _make_dir(tmp_path, "ws_session")

    workspace = service.create_workspace("ws", str(root))
    session = service.get_or_create_unstarted_session(workspace.id)

    assert session.unstarted and session.title == ""
    assert service.get_or_create_unstarted_session(workspace.id).id == session.id
    assert get_session_crud().list_ids_by_workspace(workspace.id) == [session.id]

    with main_db_factory().begin() as db:
        run = get_run_crud().create(session.id, "completed", db=db)
        get_session_crud().set_current_run_id(session.id, run.id, db=db)
    assert not get_session_crud().get(session.id).unstarted

    following = service.get_or_create_unstarted_session(workspace.id)
    assert following.id != session.id and following.unstarted


def test_only_user_sessions_without_a_run_are_unstarted() -> None:
    # fork 继承了上下文、一建好就进侧栏，委派子会话不在侧栏：没有 Run 也不算未开始。
    def record(session_type: SessionType, current_run_id: int | None = None) -> SessionRecord:
        now = utc_now()
        return SessionRecord(id=1, workspace_id=1, title="", created_at=now, updated_at=now,
                             session_type=session_type, current_run_id=current_run_id)

    assert record(SessionType.USER).unstarted
    assert not record(SessionType.USER, current_run_id=3).unstarted
    assert not record(SessionType.USER_FORK).unstarted
    assert not record(SessionType.DELEGATED).unstarted


def test_delete_workspace_removes_record(storage, tmp_path) -> None:
    # 目的：验证 delete_workspace 级联删除 session 并移除 workspace
    # 记录。潜在缺陷：记录残留或事务未提交。
    service = get_workspace_service()
    root = _make_dir(tmp_path, "ws_delete")

    workspace = service.create_workspace("ws", str(root))
    get_session_crud().create(workspace.id, "root")

    service.delete_workspace(workspace.id)

    assert _count() == 0
    assert get_session_crud().list_ids_by_workspace(workspace.id) == []
    with pytest.raises(KeyError):
        get_workspace_crud().get(workspace.id)
