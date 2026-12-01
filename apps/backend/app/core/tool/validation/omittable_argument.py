"""可省略的工具参数：可空字符串收到 ``""`` 即等于没填（``None``）。

为什么需要：strict schema 让每个字段都必填（``strict_parameters_schema``），可空字段只能填 ``null``；模型想「省略」
时常写成 ``""``。除了少数空串本身就是取值的字段（浏览器提示框的答复），空串与 ``null`` 是同一个意思；若交给
处理函数各自判断，口径就会分叉（曾经 ``start_session`` 的校验把空串当没填放行、原值却存进提议，新会话的快照
因此永久读不出来）。

为什么声明在字段上、不在 ``argument_coercion`` 里全局做：适配层只做无损的形态还原、不猜语义；「空串等于没填」
是字段的契约，写在参数模型上读者一眼可见。只转 ``""``、不去首尾空白：``" "`` 对正则与过滤字段是合法输入；正文类
字段对纯空白怎么处理由各自的校验决定。工具参数里的可空字符串字段都用它，例外登记在守卫
``tests/test_omittable_argument.py`` 里并写明理由。
"""

from typing import Annotated

from pydantic import BeforeValidator


def empty_as_omitted(value: object) -> object:
    """``""`` → ``None``，其余原样交给 strict 校验。"""
    return None if value == "" else value


OmittableStr = Annotated[str | None, BeforeValidator(empty_as_omitted)]
