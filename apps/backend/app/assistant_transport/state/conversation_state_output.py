"""会话产出清单：snapshot 顶层 ``outputs``，侧栏「产出」卡读它。

产出是「这个会话做出来、值得用户打开的东西」，有两个来源，都挂在工具 part 上：
- ``deliverables``：Agent 用 ``present_deliverables`` 声明的交付（回复上方另有交付卡）；
- ``createdFiles``：文件工具在工作区里新建的文件（只进清单，不出交付卡）。

清单是工作副本里全部 part 上这两项的纯函数，条目与交付记录同一形状（``ConversationDeliverable``），按 ``key``
去重。来源只在这里合并：交付卡（前端 ``turn-layout``）只读 part 上的 ``deliverables``，不受新建文件影响。
"""

from collections.abc import Sequence
from typing import cast

from app.assistant_transport.state.conversation_state_deliverable import validate_deliverables
from app.assistant_transport.state.conversation_state_message import ConversationStateMessage
from app.assistant_transport.state.conversation_state_part import ConversationDeliverable


def project_session_outputs(
    messages: Sequence[ConversationStateMessage],
) -> list[ConversationDeliverable]:
    """会话产出清单：按 ``key`` 去重、留最后一次、最近的在前。

    同一调用里先列交付、再列新建；跨调用按出现顺序，后出现的覆盖先出现的（先新建、后交付时取交付带的说明）。

    ``messages`` 必须是工作副本里的完整历史：发给前端的完整快照只按窗口裁剪 ``messages``，顶层清单原样带上，
    所以没加载进窗口的早期产出也在清单里。继承的消息计入（与后台看板相反）：手动 fork 会展示继承的历史与
    卡片，侧栏应一致；带上下文的委派的继承行本来就不进 Transport。撤回的回合不在工作副本里，自然不在清单里。
    """

    latest: dict[str, ConversationDeliverable] = {}
    for message in messages:
        for part in message["parts"]:
            if part["type"] != "tool-call":
                continue
            for item in (*part.get("deliverables", ()), *part.get("createdFiles", ())):
                latest.pop(item["key"], None)
                latest[item["key"]] = item
    return list(reversed(latest.values()))


def validate_session_outputs(value: object) -> None:
    """精确校验 snapshot 顶层 ``outputs``：条目同交付记录的形状，``key`` 不重复。

    异常:
        ValueError: 不满足契约。
    """

    validate_deliverables(value)
    keys = [cast(ConversationDeliverable, item)["key"] for item in cast(list[object], value)]
    if len(keys) != len(set(keys)):
        raise ValueError("snapshot outputs keys must be unique")
