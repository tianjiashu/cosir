"""正则类工具参数：在参数边界按 RE2 校验，运行时各处只管编译，不再各自校验。

为什么是 RE2 而不是 Python ``re``：见 ``app/common/linear_regex.py``。字段描述要写明 RE2 语法（不支持环视与
反向引用），模型写错时拿到的就是 RE2 给出的原因。
"""

from typing import Annotated

from pydantic import AfterValidator, BeforeValidator

from app.core.tool.validation.omittable_argument import empty_as_omitted
from app.common.linear_regex import LinearRegex

# 正则类字段描述的开头：模型按 Python re 的习惯写，环视、反向引用会被拒，``\w`` 不含中文（实测 ``\w+$``
# 在以中文结尾的行上与 re 结果不同），这三点不说就要靠报错或漏匹配才发现。
RE2_REGEX = (
    "RE2 regex (no lookaround or backreferences; \\w is ASCII-only, use \\p{Han} for Chinese)"
)


def _require_linear_regex(value: str | None) -> str | None:
    if value is not None:
        LinearRegex.compile(value)
    return value


RegexStr = Annotated[str, AfterValidator(_require_linear_regex)]
OmittableRegex = Annotated[
    str | None, BeforeValidator(empty_as_omitted), AfterValidator(_require_linear_regex)
]
