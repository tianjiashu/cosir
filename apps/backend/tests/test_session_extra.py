"""Session metadata is typed once at storage; three kinds retain their distinct ownership."""

import pytest
from pydantic import ValidationError
from sqlalchemy import select

from app.api.schemas.response.SessionResponse import SessionResponse
from app.core.workflow.message_queue.message_bodies.run_launch import RunLaunch
from app.models.session.session_extra import SessionExtra, SessionFork, SessionStart
from app.models.session.session_kind import FORK_SESSION_TYPES, SESSION_KINDS, SessionType
from app.models.session.session_record import SessionRecord
from app.storage.crud.session_crud import SessionCrud
from app.storage.crud.workspace_crud import WorkspaceCrud
from app.storage.model.session_model import SessionModel
from app.storage.store_engines import main_db_factory
from tests.session_extra_fixtures import fork_extra


@pytest.mark.usefixtures("isolated_storage")
@pytest.mark.parametrize("kind", list(SessionType))
def test_session_kind_and_typed_extra_round_trip(kind, tmp_path):
    workspace = WorkspaceCrud().create("types", str(tmp_path))
    extra = fork_extra(123, tree_parent=123) if kind in FORK_SESSION_TYPES else SessionExtra()
    deriver = SessionCrud().create(workspace.id, "deriver") if SESSION_KINDS[kind].derived else None
    session = SessionCrud().create(
        workspace.id, "session", session_type=kind, extra=extra, deriver_session_id=deriver.id if deriver else None
    )
    loaded = SessionCrud().get(session.id)
    assert loaded.session_type is kind and isinstance(loaded.extra, SessionExtra)
    assert loaded.extra == extra
    assert SessionRecord.from_model(loaded.to_model()).extra == extra
    assert loaded.to_dict()["extra"] == extra.model_dump(mode="json")
    with main_db_factory()() as db:
        raw = db.scalar(select(SessionModel.extra).where(SessionModel.id == session.id))
    assert isinstance(raw, dict) and "created_by" not in str(raw)
    response = SessionResponse.from_record(loaded).model_dump(mode="json")
    assert response["session_type"] == kind.value
    if extra.fork is not None:
        assert response["sidebar_parent_session_id"] == 123
        assert RunLaunch.from_fork(loaded) is None  # absent model does not prevent history fork
        assert loaded.extra.fork.initial_launch.reasoning_effort == "low"


@pytest.mark.parametrize(
    "kind,extra",
    [
        (SessionType.USER, fork_extra(1)),
        (SessionType.USER_FORK, SessionExtra()),
        (
            SessionType.DELEGATED,
            SessionExtra(started_by=SessionStart(session_id=1, tool_call_id="call-1", source_title="主会话")),
        ),
        # 侧栏树的上一级只给侧栏会话：委派在所有权子树里，不进侧栏。
        (SessionType.DELEGATED, SessionExtra(sidebar_parent_session_id=1)),
        (SessionType.USER, SessionExtra(deriving_call_id="call-1")),
    ],
)
def test_session_metadata_must_match_its_type(kind, extra):
    with pytest.raises(ValueError):
        extra.validate_session_type(kind)


def test_a_delegated_session_may_carry_a_copied_context():
    """带上下文的委派带复制来源；按子 Agent 配置建的不带。两种都合法，用户新建的会话不能带。"""
    fork_extra(1).validate_session_type(SessionType.DELEGATED)
    SessionExtra().validate_session_type(SessionType.DELEGATED)


def test_unknown_metadata_and_duplicate_creator_are_rejected():
    with pytest.raises(ValidationError):
        SessionExtra.model_validate({"arbitrary": 1})
    data = fork_extra(1).fork.model_dump(mode="json")
    for removed in ("created_by", "tool_call_id"):
        with pytest.raises(ValidationError):
            SessionFork.model_validate({**data, removed: "obsolete"})


@pytest.mark.usefixtures("isolated_storage")
def test_reparent_changes_only_tree_relationship(tmp_path):
    workspace = WorkspaceCrud().create("tree", str(tmp_path))
    crud = SessionCrud()
    child = crud.create(
        workspace.id, "child", session_type=SessionType.USER_FORK, extra=fork_extra(123, tree_parent=123)
    )
    with main_db_factory().begin() as db:
        assert crud.reparent_sidebar_children(workspace.id, frozenset({123}), None, db) == 1
    after = crud.get(child.id)
    assert after.extra.sidebar_parent_session_id is None
    # 分叉来源只是树关系与复制来源，不是派生方。
    assert after.extra.fork.source_session_id == 123 and after.deriver_session_id is None
    assert after.extra.fork.initial_launch == child.extra.fork.initial_launch
