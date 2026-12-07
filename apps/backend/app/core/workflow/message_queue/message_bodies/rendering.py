"""消息渲染的公共零件：给模型看的标签（构造与转义）、渲染时刻与带图片的 user 消息，供各类 body 复用。

给模型拼「标签 + 属性 + 正文」只经这里：属性值一律完整转义（引号、尖括号），正文按来源的可信程度转义——
用户本人的话只防自己那层标签（伪造别的标签也还是用户在说）；模型、其他 Agent、命令输出与通知里的文字防全部
消息层标签（否则能闭合 ``<system_notice>`` 再伪造一条「用户输入」）；外部内容再加上提示词层标签。
"""

import re
from collections.abc import Iterable, Mapping, Sequence
from datetime import datetime
from html import escape

from openai.types.chat import (
    ChatCompletionContentPartImageParam,
    ChatCompletionContentPartParam,
    ChatCompletionContentPartTextParam,
    ChatCompletionUserMessageParam,
)
from openai.types.chat.chat_completion_content_part_image_param import ImageURL

# 消息层标签：模型据它们分辨「谁在说话」。新增消息标签要登记在这里（测试核对各 body 的 TAG 都在）。
MESSAGE_TAGS: tuple[str, ...] = (
    "user_input",
    "quote",
    "system_notice",
    "agent_message",
    "background_result",
    "user_decision",
    "tool_image",
    "configuration_applied",
)
# 系统提示词的分层标签（``system_prompt_builder``）：只有外部内容需要防，提示词其余部分是本仓与用户自己的文字。
PROMPT_LAYER_TAGS: tuple[str, ...] = (
    "agent_layer",
    "tool_layer",
    "work_layer",
    "global_layer",
    "workspace_layer",
    "output_layer",
)


def escape_tags(text: str, names: Iterable[str]) -> str:
    """把正文里 ``names`` 的开、闭标签（``<name`` / ``</name``）改成 ``&lt;``，其余原样保留；可重复调用。"""

    pattern = "|".join(re.escape(name) for name in names)
    return re.sub(rf"<(/?)({pattern})(?![\w-])", r"&lt;\1\2", text)


def tag(
    name: str,
    body: str | None,
    attributes: Mapping[str, object] | None = None,
    *,
    flags: Sequence[str] = (),
    block: bool = True,
) -> str:
    """``<name a="…" flag>body</name>``：属性值完整转义；``block`` 时正文前后各换一行；``body`` 为 ``None`` 时自闭合。

    正文不在这里转义：可信程度只有调用方知道（见模块说明），调用方先用 :func:`escape_tags` 处理再交进来。
    """

    rendered = "".join(
        f' {key}="{escape(str(value), quote=True)}"' for key, value in (attributes or {}).items()
    ) + "".join(f" {flag}" for flag in flags)
    if body is None:
        return f"<{name}{rendered} />"
    separator = "\n" if block else ""
    return f"<{name}{rendered}>{separator}{body}{separator}</{name}>"


def render_time() -> str:
    """渲染时刻的本地 ISO 8601（含时区偏移）。

    秒级精度足够表达消息先后，毫秒只会给模型增加噪声。取渲染时刻而不是入队时刻：body 不保存发送
    时间，同一消息在多个 Run 中渲染也只会写进 context 一次。
    """

    return datetime.now().astimezone().isoformat(timespec="seconds")


def user_message_with_images(
    text: str, image_names: Sequence[str]
) -> ChatCompletionUserMessageParam:
    """文字加附件图片的 user 消息；没有图片时正文就是纯文字。

    图片只写本地定位符 ``cosir-attachment://<视图文件名>``（附件库里的 ``<asset_id>.<ext>``），发请求前才由
    ``vision_input`` 解析成 data URL，context 里不落 base64。用户上传的图片与工具产出的图片共用这一个拼装点。
    """
    if not image_names:
        return ChatCompletionUserMessageParam(role="user", content=text)
    content: list[ChatCompletionContentPartParam] = []
    if text:
        content.append(ChatCompletionContentPartTextParam(text=text, type="text"))
    content.extend(
        ChatCompletionContentPartImageParam(
            image_url=ImageURL(url=f"cosir-attachment://{name}"), type="image_url"
        )
        for name in image_names
    )
    return ChatCompletionUserMessageParam(role="user", content=content)
