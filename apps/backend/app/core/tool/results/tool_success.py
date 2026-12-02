"""成功工具观察的纯工厂。

本模块只承载一个纯函数：:func:`tool_success`。它是工具系统构造成功观察的
**唯一收口**，带 ``data`` 参数以承载结构化成功载荷，与 :func:`tool_error`
对称：``ToolExecutor._normalize_result`` 的兜底路径与各 handler 的成功分支
都应经此构造，确保成功观察的字段（``content``/``data`` 等）
填充方式在整个代码库一致。
"""

import copy
from collections.abc import Mapping, Sequence
from typing import Any

from app.core.tool.schemas import ToolObservation, Waiting
from app.models.message_context.message_metadata.tool_message_metadata import ToolResultFacts


def tool_success(
    tool_name: str,
    content: str | None,
    tool_call_id: str = "",
    display_data: Mapping[str, Any] | None = None,
    waiting: Waiting | None = None,
    images: Sequence[str] = (),
    facts: ToolResultFacts | None = None,
) -> ToolObservation:
    """构造成功的工具观察结果（纯工厂函数）。

    参数:
        tool_name: 触发本次成功的工具名称（与 :class:`ToolDefinition.name` 对应）。
        content: 面向模型的最小成功正文。只有模型继续工作所需的工具结果或额外
            警告才应返回；如果仅需表达成功可传 ``None``，由 workflow 生成 success。
            不要回显已经存在于工具调用参数或展示数据中的内容。
        tool_call_id: 关联本次成功的模型工具调用 id；缺省为空字符串。
        display_data: 仅供客户端展示消费的结构化数据；会写入
            ``ToolObservation.display_data``，不会回传给模型。
        waiting: 调用之后还要等什么（等决定、后台、等消息），见 ``ToolObservation.waiting``。
        facts: 交给运行时、不给模型的结构化结果（见 ``ToolResultFacts``），
            持久化为结果行 metadata。
        images: 给模型看的图片（``AttachmentService.save_image`` 返回的相对路径）；模型不支持图片时由
            observe 节点换成说明（``withhold_unviewable_images``），工具不必判断。

    返回:
        :class:`ToolObservation`：``status="success"``。

    异常:
        无。

    副作用:
        无（仅构造并返回新对象，不修改入参 ``tool``、不触发任何执行）。

    content 与 display_data 的区别:
        - ``content`` 是模型可见文本：只保留命令回显、文件内容、网页正文等后续
          推理所需的结果，或语法检查等额外警告；无额外信息时为空。
        - ``display_data`` 是「机读字典」：给上层程序逻辑消费的账本（退出码、对象
          类型等），没有时为 ``None``；例如删除文件时不把路径确认文本重复写入
          ``content``，而由 ``display_data`` 提供展示所需的类型与路径。

    返回对象的 ``display_data`` 不变量:
        ``display_data`` 只包含调用方显式提供的 UI 展示数据，不会自动混入观察对象的其它字段；
        完整正文只进入 ``observation.content``，并受全局 ``ToolOutputBudget`` 约束。
    """

    observation = ToolObservation(
        tool_name=tool_name,
        status="success",
        content=content,
        tool_call_id=tool_call_id,
        waiting=waiting,
        images=tuple(images),
        facts=facts,
    )
    observation.display_data = copy.deepcopy(dict(display_data)) if display_data else None
    return observation
