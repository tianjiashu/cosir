"""文件工具给模型看的「带行号的一行原文」：格式与「行号被抄进正文」检测的唯一落点。

``read_file``、编辑失败时的候选片段与 ``search_content`` 都按这里渲染，模型从任一处复制原文的规则
只有一条：``→`` 之后就是原文，一个字符不多。分隔符必须是非空白字符：曾用 ``N| 正文``，分隔空格紧贴
真实缩进，模型把它算进缩进，``old_string`` 因多一个空格匹配不上；工具描述里写明「去掉 ``| ``」也挡不住
（复制看的是眼前文本的样子）。``tests/test_numbered_line_guard.py`` 守着文件工具不再各自手写格式。
"""

import re

DELIMITER = "→"

_NUMBERED = re.compile(r"^\d+→")  # 字面量：守卫只放行写死的正则；与 DELIMITER 一致


def render_line(number: int, text: str) -> str:
    """``12→正文``：``read_file`` 与候选片段共用，不补位对齐（补位会让两处写法不一致）。"""

    return f"{number}{DELIMITER}{text}"


def render_search_line(path: str, number: int, text: str, *, is_match: bool) -> str:
    """``path:12→正文`` 为命中行、``path-12→正文`` 为上下文行：沿用 grep 用 ``:`` / ``-`` 区分的习惯，
    标记放在行号前，``→`` 之后仍是原文。"""

    return f"{path}{':' if is_match else '-'}{number}{DELIMITER}{text}"


def looks_line_numbered(content: str, threshold: float = 0.5) -> bool:
    """内容是否像把带行号的输出整体回写：带 ``N→`` 前缀的行占比达到 ``threshold``。

    写入类工具（``write_file``、``edit_file``）落盘前据此拒绝。
    """

    if not content:
        return False
    lines = content.split("\n")
    counted = sum(1 for line in lines if _NUMBERED.match(line))
    return counted / len(lines) >= threshold
