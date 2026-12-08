"""文本内容指纹的等价规则：只忽略空白排版，标点、文字与行首缩进照算变化。

消费方（配置对账、Skill 同一份判定）的链路行为在 ``test_configuration_notice``、``test_skill_catalog``、
``test_skill_import_conflict`` 里测；这里只钉规则本身。
"""

from __future__ import annotations

import pytest

from app.common.text_fingerprint import text_fingerprint

_BASE = "# Rules\n\n- keep tests green.\n  - nested item\n\nDone."


@pytest.mark.parametrize(
    "variant",
    [
        "# Rules  \n\n- keep tests green.\t\n  - nested item\n\nDone.",  # 行尾空白
        "# Rules\n\n\n\n- keep tests green.\n  - nested item\n\n\nDone.",  # 连续空行
        "\n\n# Rules\n\n- keep tests green.\n  - nested item\n\nDone.\n\n",  # 首尾空行
        "# Rules\n   \n- keep tests green.\n  - nested item\n\nDone.",  # 只有空白的行算空行
        _BASE.replace("\n", "\r\n"),  # CRLF
        _BASE.replace("\n", "\r"),  # CR
    ],
)
def test_whitespace_layout_is_not_a_change(variant: str) -> None:
    assert text_fingerprint(variant) == text_fingerprint(_BASE)


@pytest.mark.parametrize(
    "variant",
    [
        _BASE.replace("green.", "green。"),  # 标点
        _BASE.replace("green.", "green"),  # 删掉标点
        _BASE.replace("  - nested", "- nested"),  # 行首缩进（列表层级）
        "  " + _BASE,  # 首行缩进
        _BASE.replace("keep tests", "keep  tests"),  # 行内空白
        _BASE.replace("\n\nDone.", "\nDone."),  # 删掉段间空行
        _BASE.replace("keep", "Keep"),  # 大小写
    ],
)
def test_content_edits_are_changes(variant: str) -> None:
    assert text_fingerprint(variant) != text_fingerprint(_BASE)


def test_part_boundaries_are_kept() -> None:
    assert text_fingerprint("a", "b") != text_fingerprint("ab")
    assert text_fingerprint("a  ", "b\n") == text_fingerprint("a", "b")
