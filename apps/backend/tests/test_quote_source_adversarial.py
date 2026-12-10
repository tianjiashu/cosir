"""对抗测试 A：摘录来源（``quote`` 的 ``source`` / ``url`` / ``path``）的后端一侧。

语法判定（五种 source、``url`` 只配 web、带 path 不带 source、非法整段为普通文本、空白与行号页码数字的判定与前端一致）
已并入跨语言契约 ``apps/desktop/lib/assistant/capsules/contract/capsule-grammar-cases.json``，由 ``test_capsule_marks.py``
读取；这里只留模型可见出处与上限等后端独有的规则。
"""

from __future__ import annotations

from app.models.message_context.capsules.capsule_grammar import (
    CapsuleSegment,
    Segment,
    TextSegment,
)
from app.models.message_context.capsules.grammar.quote_capsule import QuoteCapsule
from app.models.message_context.capsules.grammar.ref_capsule import RefCapsule


# 不变量 3：模型看到的出处——网页有地址时给地址，五种 source 各有说法；带 path 时只给位置，不混入 source。
def test_model_source_per_origin() -> None:
    def parse(text: str) -> QuoteCapsule:
        [segment] = Segment.parse(text)
        assert isinstance(segment, CapsuleSegment) and isinstance(segment.capsule, QuoteCapsule)
        return segment.capsule

    assert parse('<quote source="web" url="https://e.com/a" text="a" />').model_source() == "https://e.com/a"
    assert parse('<quote source="web" text="a" />').model_source() == "web page"
    assert parse('<quote source="terminal" text="a" />').model_source() == "terminal output"
    assert parse('<quote source="reply" text="a" />').model_source() == "assistant reply"
    assert parse('<quote source="tool" text="a" />').model_source() == "tool result"
    assert parse('<quote path="d.pdf" page="3" text="a" />').model_source() == "d.pdf p.3"
    assert parse('<quote text="a" />').model_source() is None


# 别的会话的内容写明会话编号，且不出现「assistant」：模型会把它读成自己说的。名字只给界面看。
def test_model_source_names_the_other_session() -> None:
    def source(kind: str) -> str | None:
        return QuoteCapsule(text="a", source=kind, session="501", name="审查代码").model_source()  # type: ignore[arg-type]

    assert source("reply") == "reply in session 501"
    assert source("user") == "user message in session 501"
    assert source("tool") == "tool result in session 501"
    assert source("terminal") == "terminal output in session 501"


# 不变量 2/3：8000 字上限两侧同值；上限按「字」计。前端按 UTF-16 长度裁剪，emoji 在前端算 2、后端算 1，前端不超后端即可。
def test_quote_limit_counts_code_points() -> None:
    assert QuoteCapsule.MAX_TEXT_LENGTH == 8000
    capsule = QuoteCapsule(text="😀" * 8000, source="reply")
    assert len(capsule.text) <= QuoteCapsule.MAX_TEXT_LENGTH


# 工作区引用保留行号：ref 的 lines 与 quote 共用一条规则，倒序拒绝、相等接受。
def test_ref_lines_rule_shared_with_quote() -> None:
    assert Segment.parse('<ref path="a.py" lines="3-3" />') == [CapsuleSegment(capsule=RefCapsule(path="a.py", lines="3-3"))]
    assert Segment.parse('<quote path="a.py" lines="5-1" text="a" />') == [
        TextSegment(text='<quote path="a.py" lines="5-1" text="a" />')
    ]
