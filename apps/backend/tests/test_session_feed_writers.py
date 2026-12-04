"""目录的写入方在提交后推送失效、删除路径推送实际删掉的 Session：侧栏只经推送得知目录变化与删除，
漏一个写入方就有一类变化永远不出现。"""

from __future__ import annotations

from pathlib import Path

import pytest

from app.models.session.session_kind import SessionType
from app.service import depends
from app.storage.crud.session_crud import SessionCrud
from tests.session_extra_fixtures import fork_extra

pytestmark = pytest.mark.usefixtures("backend_env")


class _RecordingFeed:
    def __init__(self) -> None:
        self.events: list[tuple[object, ...]] = []

    def publish_catalog(self, workspace_id: int, session_type: SessionType) -> None:
        self.events.append(("catalog", workspace_id, session_type))

    def publish_session_catalog(self, session_id: int) -> None:
        self.events.append(("session_catalog", session_id))

    def publish_workspaces(self) -> None:
        self.events.append(("workspaces",))

    def publish_removed(self, session_ids: frozenset[int]) -> None:
        self.events.append(("removed", session_ids))

    def removed(self) -> list[frozenset[int]]:
        return [event[1] for event in self.events if event[0] == "removed"]  # type: ignore[misc]


@pytest.fixture
def feed(monkeypatch: pytest.MonkeyPatch) -> _RecordingFeed:
    recording = _RecordingFeed()
    monkeypatch.setattr(depends, "get_session_feed", lambda: recording)
    return recording


def test_workspace_and_session_writes_publish_after_commit(feed: _RecordingFeed, tmp_path: Path) -> None:
    workspaces = depends.get_workspace_service()
    sessions = depends.get_session_service()
    root = tmp_path / "ws"
    root.mkdir()

    workspace = workspaces.create_workspace("ws", str(root))
    assert feed.events == [("workspaces",)]
    workspaces.create_workspace("again", str(root))  # 复用既有记录：目录没变
    assert feed.events == [("workspaces",)]

    session = workspaces.get_or_create_unstarted_session(workspace.id)
    assert feed.events[-1] == ("catalog", workspace.id, SessionType.USER)

    sessions.update_title(session.id, "named")
    assert feed.events[-1] == ("session_catalog", session.id)
    assert SessionCrud().get(session.id).title == "named"
    published = len(feed.events)
    sessions.update_title(session.id, "named")  # 标题没变：不写库、不推送
    assert len(feed.events) == published

    sessions.delete_session(session.id)
    assert feed.events[-2:] == [
        ("removed", frozenset({session.id})),
        ("catalog", workspace.id, SessionType.USER),
    ]

    workspaces.delete_workspace(workspace.id)
    assert feed.events[-1] == ("workspaces",)


# 目的：删除会话推送这次实际删掉的全部 id（委派子树、选了一起删除的侧栏后代）；潜在缺陷：只推根，
# 前端留着已删子会话的状态或停在已删的分叉页上。
@pytest.mark.asyncio
async def test_session_delete_publishes_every_removed_session(feed: _RecordingFeed, tmp_path: Path) -> None:
    workspace = depends.get_workspace_crud().create("ws", str(tmp_path))
    crud = depends.get_session_crud()
    root = crud.create(workspace.id, "root").id
    delegated = crud.create(workspace.id, "child", SessionType.DELEGATED, deriver_session_id=root).id
    grandchild = crud.create(
        workspace.id, "grandchild", SessionType.DELEGATED, deriver_session_id=delegated
    ).id
    fork = crud.create(
        workspace.id, "fork", SessionType.USER_FORK, extra=fork_extra(root, tree_parent=root)
    ).id
    fork_child = crud.create(
        workspace.id, "fork child", SessionType.DELEGATED, deriver_session_id=fork
    ).id
    service = depends.get_session_service()

    deleted = await service.delete_session_tree(fork)
    assert deleted == {fork, fork_child}
    assert feed.removed() == [frozenset({fork, fork_child})]

    fork2 = crud.create(
        workspace.id, "fork2", SessionType.USER_FORK, extra=fork_extra(root, tree_parent=root)
    ).id
    deleted = await service.delete_session_tree(root, with_children=True)
    assert deleted == {root, delegated, grandchild, fork2}
    assert feed.removed()[-1] == frozenset({root, delegated, grandchild, fork2})


# 目的：删除工作区同样推送其下全部 Session（含未开始的会话与委派子会话）；潜在缺陷：只发工作区失效，
# 正在看的会话页不知道自己没了。
def test_workspace_delete_publishes_every_removed_session(feed: _RecordingFeed, tmp_path: Path) -> None:
    workspaces = depends.get_workspace_service()
    root = tmp_path / "ws"
    root.mkdir()
    workspace = workspaces.create_workspace("ws", str(root))
    unstarted = workspaces.get_or_create_unstarted_session(workspace.id).id
    crud = depends.get_session_crud()
    user = crud.create(workspace.id, "user").id
    delegated = crud.create(workspace.id, "child", SessionType.DELEGATED, deriver_session_id=user).id

    workspaces.delete_workspace(workspace.id)

    assert feed.removed() == [frozenset({unstarted, user, delegated})]
    assert feed.events[-1] == ("workspaces",)


# 目的：整表帧覆盖全部现存 Session，前端据此对账存在性；潜在缺陷：整表漏掉委派子会话或还没有 Run 的
# 会话，前端把它们当成已删除。
def test_full_table_covers_delegated_and_run_less_sessions(tmp_path: Path) -> None:
    from app.service.session.session_feed import SessionFeed

    workspace = depends.get_workspace_crud().create("ws", str(tmp_path))
    crud = depends.get_session_crud()
    user = crud.create(workspace.id, "user").id
    delegated = crud.create(workspace.id, "child", SessionType.DELEGATED, deriver_session_id=user).id

    statuses = SessionFeed().statuses()

    assert {user, delegated} <= statuses.keys()
    assert statuses[user].execution_status is None
    assert statuses[delegated].execution_status is None
