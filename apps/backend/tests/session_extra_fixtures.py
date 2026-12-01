"""Typed Session metadata fixtures shared by lifecycle and fork tests."""

from app.models.session.session_extra import SessionExtra, SessionFork, SessionForkLaunch


def fork_extra(
    source_session_id: int, *, model_config_id: int | None = None, tree_parent: int | None = None
) -> SessionExtra:
    """复制来源；``tree_parent`` 是侧栏树上的上一级（只有侧栏会话能带，委派副本不传）。"""
    return SessionExtra(
        fork=SessionFork(
            source_session_id=source_session_id,
            source_title="Source",
            initial_launch=SessionForkLaunch(
                agent_id="main_agent",
                model_config_id=model_config_id,
                reasoning_effort="low",
            ),
        ),
        sidebar_parent_session_id=tree_parent,
    )

