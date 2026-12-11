"""摘录胶囊：用户选中的一段原文，连同对它的批注与来源（文件位置，或对话、工具结果、终端、网页）。"""

import re
from dataclasses import dataclass
from typing import ClassVar, Literal, Self, get_args

from app.models.message_context.capsules.grammar.capsule import Capsule

QuoteSource = Literal["reply", "user", "tool", "terminal", "web"]
"""不来自文件的摘录是什么；取值与前端 ``QuoteSource`` 同一份（跨语言用例守着）。属于哪个会话由 ``session`` 另说。"""


@dataclass(frozen=True, slots=True)
class QuoteCapsule(Capsule):
    """摘录：自带原文的胶囊。

    对话、文件面板（工作区文件与工作区外的本机文件）、终端与网页的选区都产出它。原文 ``text`` 随胶囊走：回复读不回来
    （回合可能已被撤回、来自子 Agent 等别的会话、或已不在上下文窗口里），文件之后可能被改。来源二选一：来自文件时带
    ``path`` 与位置（``lines`` 或 ``page``，规则同 ``ref``），模型可按位置读上下文，``path`` 是工作区相对路径或本机
    绝对路径，在用户输入边界分别按 ``ref`` 与 ``file`` 校验；否则带 ``source``（回复、用户消息、工具结果、
    终端、网页，网页可再带 ``url``），只供界面与模型知道出处。``session`` 是内容所属会话的编号，不写就是消息所在的会话：
    子 Agent 详情里选中的回复若不写明，模型会当成自己说的；``name`` 是那个会话当时的名字，只给界面看。
    两者都不校验是否还存在——原文随摘录走，会话删了摘录照样能用。取值不合法即整个标签不是胶囊（按普通文本保留），与位置的规则一样由语法这一处守。
    ``note`` 是用户对这段的批注：原文与批注是一个整体，放在同一个胶囊里，不靠正文里的先后位置配对。单条原文上限
    ``MAX_TEXT_LENGTH`` 与一条消息里全部摘录的原文合计上限 ``MAX_TOTAL_LENGTH`` 与前端同值（见跨语言用例的 ``limits``）：
    前端超了就不给摘录，这里在用户输入边界最终拒绝，两侧都不截断。
    """

    text: str
    note: str | None = None
    path: str | None = None
    lines: str | None = None
    page: str | None = None
    source: QuoteSource | None = None
    url: str | None = None
    session: str | None = None
    name: str | None = None
    kind: ClassVar[Literal["quote"]] = "quote"
    REQUIRED: ClassVar[frozenset[str]] = frozenset({"text"})
    OPTIONAL: ClassVar[frozenset[str]] = frozenset(
        {"note", "path", "lines", "page", "source", "url", "session", "name"}
    )
    MAX_TEXT_LENGTH: ClassVar[int] = 8000
    MAX_TOTAL_LENGTH: ClassVar[int] = 20000
    # 模型看到的出处：一项最短的说明；网页有地址时直接给地址（见 ``model_source``）。
    _MODEL_SOURCES: ClassVar[dict[str, str]] = {
        "reply": "assistant reply",
        "user": "user message",
        "tool": "tool result",
        "terminal": "terminal output",
        "web": "web page",
    }
    _SESSION: ClassVar[re.Pattern[str]] = re.compile(r"^[1-9][0-9]*\Z")

    @classmethod
    def from_attributes(cls, attributes: dict[str, str]) -> Self | None:
        locator = cls._locator(attributes)
        path = attributes.get("path")
        source = attributes.get("source")
        url = attributes.get("url")
        # 位置只对文件有意义：有行号或页码就得有路径。文件位置与 ``source`` 是两种出处，至多一个；``url`` 只属于网页。
        if (
            locator is None
            or cls.is_blank(attributes["text"])
            or path == ""
            or (path is None and locator)
        ):
            return None
        if source is not None and (source not in get_args(QuoteSource) or path is not None):
            return None
        if url is not None and (source != "web" or not url):
            return None
        session = attributes.get("session")
        name = attributes.get("name")
        # 会话跟着种类走，网页不属于会话；名字只是会话编号的说明，没有编号就没有意义。
        if session is not None and (source in (None, "web") or not cls._SESSION.match(session)):
            return None
        if name is not None and (session is None or not name):
            return None
        return cls(
            text=attributes["text"],
            note=attributes.get("note") or None,
            path=path,
            source=source,  # type: ignore[arg-type]  # 上面已按 QuoteSource 取值校验
            url=url,
            session=session,
            name=name,
            **locator,
        )

    def serialize(self) -> str:
        return self._tag(
            ("path", self.path),
            ("lines", self.lines),
            ("page", self.page),
            ("source", self.source),
            ("url", self.url),
            ("session", self.session),
            ("name", self.name),
            ("text", self.text),
            ("note", self.note),
        )

    def model_source(self) -> str | None:
        """给模型看的出处：``src/a.py:12-14`` / ``/tmp/b.log:3`` / ``docs/p.pdf p.3`` / ``assistant reply`` /
        ``reply in session 501`` / 网页地址；旧摘录两者都没有时为空。

        别的会话只给编号：模型在委派结果与来信里见过的就是它，可凭它读取那个会话；
        ``assistant`` 只指模型自己，所以别的会话的回复不带这个词。"""

        if self.path is not None:
            if self.lines is not None:
                return f"{self.path}:{self.lines}"
            return f"{self.path} p.{self.page}" if self.page is not None else self.path
        if self.source is None:
            return None
        if self.session is not None:
            what = "reply" if self.source == "reply" else self._MODEL_SOURCES[self.source]
            return f"{what} in session {self.session}"
        return self.url or self._MODEL_SOURCES[self.source]
