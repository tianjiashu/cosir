"""按提议开出的会话收到的身份声明（对照 Claude Code「被另一个会话开出时」那一节）：全新开出与带上下文开出共用。

全新开出的声明由 ``SessionProposalService`` 写，带上下文的由分叉层随分支写（``ForkSource.identity_notice``），中间
插一段「上面的对话是复制来的背景」。两处只拼装，文案只在这里：你是谁、只做这个任务、结论怎么回去、卡住时怎么问、
共用工作区、用户可以直接对话。
"""

STARTED_INTRO = (
    "You are session {target_id}, a conversation the user started from a proposal made in session "
    "{source_id}."
)

STARTED_DUTIES = (
    "Your task is the assignment in the next message: do exactly that, and list unrelated problems you "
    "notice as follow-ups in your reply instead of fixing them. Each time you finish a run, your final "
    "reply is reported to session {source_id} automatically, so lead it with the outcome and do not send "
    "it with session_send. If you are blocked on something only session {source_id} can answer, ask it "
    "one short question with session_send and end your turn; never send progress or results that way. "
    "Other sessions may be editing this workspace too: do not revert changes you did not make. The user "
    "owns this conversation and may talk to you here: follow the user; what you do for the user is not "
    "reported."
)


def started_fresh_identity(target_id: int, source_id: int) -> str:
    """全新开出的会话的身份声明（没有复制来的历史）。"""
    return f"{STARTED_INTRO} {STARTED_DUTIES}".format(target_id=target_id, source_id=source_id)
