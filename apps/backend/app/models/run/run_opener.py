"""Run 由谁开出（``RunModel.opened_by``）：建 Run 时由调度判定写下，之后不变。

为什么是 Run 的事实：开 Run 的那条输入并入 context 后才能按行认出来，而调度在 Run 建出来之前就要知道
「这个会话自主人上次开口以来自己动了几次」（``AutoRunBudget``）；派生汇报与会话管理工具也只问「是不是用户
开的」。三处都读这一列，不再逐行扫描上下文。

主人（``PRINCIPAL_OPENERS``）：侧栏会话（主会话、子会话）是用户，子 Agent 是委派方。按开 Run 的那条输入的来源判定
（``PendingMessages.opener``），与会话类型无关：用户经接口直接给子 Agent 发的话也记为用户开的。
"""

from enum import StrEnum


class RunOpener(StrEnum):
    # 用户亲手打的输入。
    USER = "user"
    # 委派方交给子 Agent 的任务说明或追加（来源 ``relation="delegated"`` 的用户输入）。
    DERIVER = "deriver"
    # 不是主人：Agent 消息（汇报、旁人的 ``session_send``），以及提议方给子会话的任务说明（``relation="started"``）。
    AGENT = "agent"
    # 没有输入开头：后台结论等非输入消息续跑，配置继承当前 Run。
    CONTINUATION = "continuation"


PRINCIPAL_OPENERS = frozenset({RunOpener.USER, RunOpener.DERIVER})
