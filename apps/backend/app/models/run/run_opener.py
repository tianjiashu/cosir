"""Run 由谁开出（``RunModel.opened_by``）：建 Run 时由调度判定写下，之后不变。

为什么是 Run 的事实：开 Run 的那条输入并入 context 后才能按行认出来，而调度在 Run 建出来之前就要知道
「这个会话自主人上次开口以来自己动了几次」（``AutoRunBudget``）；派生汇报与会话管理工具也只问「是不是用户
开的」。三处都读这一列，不再逐行扫描上下文。

主人（``PRINCIPAL_OPENERS``）：侧栏会话是用户，委派子会话是派生方——前者只收得到用户输入，后者只收得到
派生方的任务，所以判定与会话类型无关。
"""

from enum import StrEnum


class RunOpener(StrEnum):
    # 用户输入。
    USER = "user"
    # 派生方交给委派子会话的任务说明或追加消息（``MessageSource.from_deriver``）。
    DERIVER = "deriver"
    # 其他 Agent 的消息：汇报、旁人的 ``session_send``、提议开出时的任务说明。
    AGENT = "agent"
    # 没有输入开头：后台结论等非输入消息续跑，配置继承当前 Run。
    CONTINUATION = "continuation"


PRINCIPAL_OPENERS = frozenset({RunOpener.USER, RunOpener.DERIVER})
