"""用户输入消息：胶囊标签正文、展示绑定与它携带的发起配置；主人以用户身份交代的工作也是它（带 ``origin``）。

展示绑定是入队前校验并规范化的胶囊文本（``<file>`` / ``<ref>`` / ``<skill>`` 指针，Skill 已补
``path``；``<quote>`` 摘录），供快照投影与编辑复用。模型正文由它派生：指针原样保留，摘录展开成
``<quote>`` 块——属性里转义成单行的原文对模型是噪声，来源定位只服务界面。图片只带路径，发请求前才由
``vision_input`` 解析成 data URL。
"""

from __future__ import annotations

from typing import ClassVar

from openai.types.chat import ChatCompletionUserMessageParam

from app.core.workflow.message_queue.message_bodies.base import (
    EnqueuedMessageBody,
    SessionMessageKind,
    WakeScope,
)
from app.core.workflow.message_queue.message_bodies.rendering import (
    MESSAGE_TAGS,
    escape_tags,
    render_time,
    tag,
    user_message_with_images,
)
from app.core.workflow.message_queue.message_bodies.run_launch import RunLaunch
from app.models.message_context.capsules.capsule_grammar import CapsuleSegment, Segment
from app.models.message_context.capsules.grammar.quote_capsule import QuoteCapsule
from app.models.message_context.conversation_input import InputOrigin
from app.models.message_context.message_metadata.user_message_metadata import (
    UserInputPresentation,
    UserMessageMetadata,
)


class UserInputBody(EnqueuedMessageBody):
    """用户输入：入队前已校验并规范化胶囊指针；与 Agent 消息一样可交接新 Run。

    带 ``origin`` 的是主人（委派方、提议方）以用户身份交代的工作：界面画成用户气泡、模型读成指令、开启回合，
    和用户开口一样；但正文是 Agent 写的纯文本，按 Agent 文本转义、不解析胶囊、不带图片，模型从标签属性知道是谁写的。
    只属于用户本人的规则（撤回与编辑、打断在途工作、作废提问、起标题、用户开的 Run 不汇报）只问 :attr:`from_user`。
    """

    KIND: ClassVar[SessionMessageKind] = "user_input"
    TAG: ClassVar[str] = "user_input"
    QUOTE_TAG: ClassVar[str] = "quote"
    PROMPT_GUIDE: ClassVar[str | None] = (
        "the user's own words to you. Capsules in it are pointers the user attached: "
        "`<file path>` is a local file, `<ref path>` a workspace path (an empty path means "
        "the workspace root) with optional `lines` or `page`, `<skill name path>` a Skill "
        "the user picked for this request (load it, then follow it). A `<quote>` block is a "
        "verbatim excerpt the user selected from earlier conversation content: an assistant reply, "
        "a tool result shown in the conversation, or the user's own earlier message (in this "
        "conversation or another session such as a sub-agent's); or, when it has a `source`, from that "
        "workspace file location as it read then (read the file for context); the line right after "
        "it is the user's remark on that excerpt, and the user's words are the request, not the "
        "excerpt. "
        "`image_paths` lists each attached image's full-resolution original (read-only; copy it "
        "before editing) and its size; the included images may be scaled down. "
        "With `from`, the user did not type it: session `source_session_id` wrote it as "
        'this session\'s assignment (relation="delegated": the agent that delegated you; "started": the '
        "session that opened this one for the user); carry it out."
    )
    PRIORITY: ClassVar[int] = 1
    DEFAULT_PROJECTED: ClassVar[bool] = True
    WAKE: ClassVar[WakeScope] = "new_or_active"
    text: str
    launch: RunLaunch
    presentation: UserInputPresentation
    origin: InputOrigin | None = None

    @classmethod
    def assignment(cls, text: str, *, origin: InputOrigin, launch: RunLaunch) -> UserInputBody:
        return cls(text=text, launch=launch, presentation=UserInputPresentation(text=text), origin=origin)

    @property
    def from_user(self) -> bool:
        return self.origin is None

    def render(self) -> tuple[ChatCompletionUserMessageParam, UserMessageMetadata]:
        """模型正文与展示绑定同一份；有图时图片以本地 locator 随消息发出，不落盘 base64。"""

        metadata = UserMessageMetadata(
            kind="user_input", presentation=self.presentation, origin=self.origin
        )
        # 有图无字也照常发标签：输入协议承诺每条 user 消息都带一个标签，空标签比无标签好认。
        content = user_message_with_images(
            self._tagged_text(), [image.name for image in self.presentation.images]
        )
        return content, metadata

    def _tagged_text(self) -> str:
        """起始标签的 ``hint`` 提醒模型遵循系统提示词的 ``output_layer``。

        标签正文是用户输入的胶囊正文，转义同名标签后放入，用户输入里的 ``</user_input>``
        不能伪造消息边界；有图片时在原文之后逐行列出原图路径与尺寸（裁剪坐标用这个尺寸）。
        """

        attributes: dict[str, object] = {"time": render_time(), "hint": "Follow the output_layer rules."}
        if self.origin is not None:
            # 主人写的：Agent 文本，防全部消息层标签（伪造不出通知或另一条输入），不按胶囊解析。
            attributes |= {
                "from": self.origin.name,
                "source_session_id": self.origin.session_id,
                "relation": self.origin.relation,
            }
            return tag(self.TAG, escape_tags(self.text, MESSAGE_TAGS), attributes, block=False)
        img_paths = "".join(
            f"\n- {image.source} ({image.width}x{image.height})"
            for image in self.presentation.images
        )
        if img_paths:
            img_paths = "\nimage_paths:" + img_paths
        return tag(
            self.TAG,
            escape_tags(self._model_text(), (self.TAG,)) + img_paths,
            attributes,
            block=False,
        )

    def _model_text(self) -> str:
        """模型看到的正文：摘录胶囊展开成独占几行的 ``<quote>`` 块，批注紧跟其后；原文转义同名标签防伪造边界。"""

        return "".join(
            self._quote_block(segment.capsule)
            if isinstance(segment, CapsuleSegment) and isinstance(segment.capsule, QuoteCapsule)
            else segment.serialize()
            for segment in Segment.parse(self.text)
        )

    @classmethod
    def _quote_block(cls, quote: QuoteCapsule) -> str:
        source = quote.source()
        note = f"{quote.note}\n" if quote.note else ""
        block = tag(
            cls.QUOTE_TAG,
            escape_tags(quote.text, (cls.QUOTE_TAG,)),
            {"source": source} if source else None,
        )
        return f"\n{block}\n{note}"
