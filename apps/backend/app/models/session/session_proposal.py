"""一次 ``start_session`` 提议：用户点开始时据此开出会话。"""

from typing import Literal

from pydantic import BaseModel, ConfigDict

SessionProposalContext = Literal["fresh", "fork"]
# 谁要开这个会话：用户在对话里要求了（调用当场开出），还是 Agent 自己提议（用户点开始才开）。
SessionProposalInitiation = Literal["user_asked", "own_initiative"]
# 用户对一张待开始的提议做出的、不是「开始」的结局：不要了（✕），或在提议所在的会话里自己做。开始不在这里：它的
# 事实是被开出一方的 ``SessionExtra.started_by``。
SessionProposalOutcome = Literal["dismissed", "done_here"]


class SessionProposal(BaseModel):
    """提议的内容：会话标题、交给它的任务说明与背景（全新会话才有）、带不带发起方的上下文，以及谁要开它。

    随提议调用的结果行持久化（``ToolResultFacts.session_proposal``），是开出会话时唯一读取的来源：
    卡片展示数据只服务 UI，不当事实读；撤回提议所在的回合即让提议失效（行移出上下文）。
    """

    model_config = ConfigDict(extra="forbid", frozen=True)

    title: str
    message: str
    context: SessionProposalContext
    initiation: SessionProposalInitiation
    background: str | None = None

    def brief(self, source_session_id: int) -> str:
        """开出时交给新会话的任务说明（同一条 Agent 消息）。全新会话没有继承的对话：背景在前、任务在后（对照 Claude
        Code），读者先知道前因再看要做什么；带上下文的会话前因就在历史里，只给任务。"""
        if self.background is None:
            return self.message
        return (
            f"Background (from session {source_session_id}):\n{self.background}\n\n"
            f"Task:\n{self.message}"
        )
