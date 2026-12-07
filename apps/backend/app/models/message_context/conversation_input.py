"""会话之间的消息是谁发来的：Agent 消息的发送方与汇报，以及主人以用户身份交代工作时的来源。随消息一起持久化与投影。"""

from typing import Literal

from pydantic import BaseModel, ConfigDict

ReportEnding = Literal["interim", "final", "paused"]
"""一份汇报之后还会怎样（``AgentReport.ending``）：

- ``interim``：它名下还有工作在跑，那些工作回来时它会自己接着跑、再汇报；
- ``final``：没有会回到它那里的工作了，这就是它的结论；
- ``paused``：它名下还有工作在跑，但它不会自己接着跑（自动续跑额度用完：上一个 Run 失败，或连续自动 Run
  到上限，见 ``AutoRunBudget``）。那些工作的结果扣在它的队列里，由派生方决定让它继续（发消息）还是收回。
"""


class AgentReport(BaseModel):
    """派生 Session 的一次汇报：它的某个 Run 以什么结局落定，之后还会怎样（``ending``）。

    由编排在 Run 落定时生成（``core.orchestration.reporting``），不是 Agent 写的。
    """

    model_config = ConfigDict(extra="forbid", frozen=True)
    status: Literal["completed", "failed"]
    ending: ReportEnding
    # ``interim`` / ``paused`` 时，落定那一刻还会回到它那里的工作的名字（后台命令的意图、派生 Session 的标题），
    # 只用来告诉派生方「还在跑什么」、不投影到前端。可能为空：结论正写入队列的那一刻工作已出名单，结局只看 ``ending``。
    still_running: tuple[str, ...] = ()


class MessageSource(BaseModel):
    """Agent 消息的发送方：去哪儿看它（``session_id``）、叫它什么（``name``，发送时的显示名快照），以及
    这条消息是不是它的汇报（``report``）。

    Agent 消息只剩信息：下级的汇报（来源是下级自己）与会话之间的普通消息。主人交代的工作不走这里，是带
    :class:`InputOrigin` 的用户输入。名字是快照，来源改名或被删不回写已发出的消息。
    ``report`` 放在来源上而不是消息上：它说的是「谁以什么身份发来」，随来源一起持久化、投影，各条
    路径不必另带一个字段。
    """

    model_config = ConfigDict(extra="forbid", frozen=True)
    session_id: int
    name: str
    report: AgentReport | None = None


InputRelation = Literal["delegated", "started"]
"""主人和收件会话的关系：``delegated`` 是委派方之于子 Agent（任务说明与之后的追加），``started`` 是提议方
之于它开出的子会话（只有开出时的那份任务说明；子会话归用户，提议方之后再发来的是普通 Agent 消息）。"""


class InputOrigin(BaseModel):
    """一条用户输入不是用户亲手打的、而是主人以用户身份交代的：写它的会话与关系。

    为什么是用户输入而不是 Agent 消息：主人交代的是这个会话要做的工作，界面画成用户气泡、模型读成指令、
    开启回合，和用户开口一样。为什么必须带来源：规则要分清「用户本人」与「主人」——用户本人开的 Run 不汇报，
    主人开的照常汇报；撤回、编辑、打断在途工作、作废提问、起标题只属于用户本人的话；正文是 Agent 写的，
    按 Agent 文本转义。这些判断只问 ``UserInputBody.from_user`` / ``UserMessageMetadata.from_user``，
    不各自比较种类。名字是发出时的快照。
    """

    model_config = ConfigDict(extra="forbid", frozen=True)
    session_id: int
    name: str
    relation: InputRelation
