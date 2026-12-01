"""停下时的提醒：委派子会话要给出最终回复时，名下还有没了结的派生会话，先提醒一次再完成。

在 cosir 里模型停下就是 Run 完成（``model_node``），随之交汇报、跑结构化输出。子会话忘了等下游就停下，交上去
的是「我在等」的半成品，还标成中间结果。所以停下之前问一次：要结果就 ``wait_messages``，不要就把完整答复
再写一遍（只汇报最后一条回复）——对照 Claude Code：子 Agent 起的后台子 Agent 没回来之前，它停不下来。这里不
强制，只提醒，模型可能确实不需要。

只提醒委派子会话（``SessionKind.user_facing`` 为假）：侧栏会话停下就是给用户的答复，结果到了会开新 Run。
只看派生会话、不看后台命令：命令里有不会自己结束的服务，提醒会诱使模型挂起不醒。

run 级通知（``NOTICE_LEVELS``）：经 ``mailbox.notify`` 投，基准取上下文——本 Run 里最近一条提醒列着同一批会话就
不再提醒，模型听完仍停下即照常完成；名下的会话变了（又派了新的）才再提醒。
不等的后果按额度说（中间结果或已暂停），与汇报的三态结局同一个判定。
"""

from __future__ import annotations

from app.core.context.runtime_message_context_manager import RuntimeMessageContextManager
from app.core.orchestration.outstanding_work import OutstandingWork
from app.core.tool.schemas import TOOL_WAIT_MESSAGES
from app.core.workflow.auto_run_budget import AutoRunBudget
from app.core.workflow.execution_state.runtime_context import RuntimeContext
from app.core.workflow.message_queue.session_message import NoticeBody
from app.models.session.session_kind import SESSION_KINDS


def finish_reminder(rc: RuntimeContext, context: RuntimeMessageContextManager) -> NoticeBody | None:
    """该提醒时返回提醒通知，否则 ``None``；同步读库。

    ``wait_messages`` 不在这次请求的准入名单里（子 Agent 配置没给、或被禁用）时不提醒：唯一能做的就是结束，
    提醒只会白白多一步。准入只认 ``RequestTools`` 这一个事实源。
    """
    if SESSION_KINDS[rc.session.session_type].user_facing:
        return None
    if TOOL_WAIT_MESSAGES not in rc.request_tools(context).admitted:
        return None
    derived = OutstandingWork.of(rc.session.id).sessions
    if not derived:
        return None
    items = sorted(f"session:{session.id}" for session in derived)
    latest = context.latest_notice("finish_reminder")
    if latest is not None and latest[0] == rc.run.id and latest[1].open_items == items:
        return None
    names = ", ".join(session.title for session in derived)
    # 不等时之后会怎样，由额度回答（``AutoRunBudget``：此刻读到的就是这个 Run 完成之后的判定）：会自己接着跑就是
    # 中间结果，不会就是「已暂停」——不能对模型承诺它会再跑。
    after = (
        "it is reported as interim, and you run again to report once they finish."
        if AutoRunBudget.read(rc.session.id).resumes
        else "it is reported as paused: you have used up your automatic runs, so you will not run again "
        "on your own, and the session that delegated you decides whether you continue."
    )
    # 「只汇报最后一条回复」必须说：最终回复只取 Run 的最后一条（``final_reply``），模型听完提醒若只回一句「好的」，
    # 前面那份完整答复就不进汇报。所以不等时要它把完整答复再写一遍，宁可多花 token，也不在最终回复规则里加特例。
    return NoticeBody(
        content=(
            f"You are about to finish, but sessions you derived are still working: {names}. Only your last "
            "reply is reported to the session that delegated you. If your answer needs their results, call "
            f"{TOOL_WAIT_MESSAGES}; their reports wake you, then write your complete answer. If it does not, "
            f"reply again with your complete answer: {after}"
        ),
        notice_kind="finish_reminder",
        open_items=items,
    )
