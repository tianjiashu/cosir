"""可空字符串工具参数的「空串等于没填」契约（``OmittableStr``）。"""

import types
from typing import Union, get_args, get_origin

import pytest
from pydantic import BaseModel, BeforeValidator
from pydantic.fields import FieldInfo

from app.common.config.configuration import get_tool_registry
from app.core.tool.validation.arguments import validate_tool_arguments
from app.core.tool.validation.omittable_argument import empty_as_omitted
from app.tools.tool_models.search_content_args import SearchContentArgs


def _is_optional_str(annotation: object) -> bool:
    return get_origin(annotation) in (Union, types.UnionType) and set(get_args(annotation)) == {
        str,
        type(None),
    }


def _nested_models(annotation: object) -> list[type[BaseModel]]:
    if isinstance(annotation, type) and issubclass(annotation, BaseModel):
        return [annotation]
    return [model for arg in get_args(annotation) for model in _nested_models(arg)]


def _omittable(field: FieldInfo) -> bool:
    return any(
        isinstance(m, BeforeValidator) and m.func is empty_as_omitted for m in field.metadata
    )


# 空串本身就是一种取值、与 null 不同的字段：字段 → 理由。
_EMPTY_IS_A_VALUE = {
    # 提示框的答复：空串是「清空默认答案再确定」，null 是「保留默认答案」。
    "DialogAction.text": "prompt answer",
}


def _undeclared(model: type[BaseModel], seen: set[type[BaseModel]]) -> list[str]:
    if model in seen:
        return []
    seen.add(model)
    problems = []
    for name, field in model.model_fields.items():
        qualified = f"{model.__name__}.{name}"
        if (
            _is_optional_str(field.annotation)
            and not _omittable(field)
            and qualified not in _EMPTY_IS_A_VALUE
        ):
            problems.append(qualified)
        for nested in _nested_models(field.annotation):
            problems.extend(_undeclared(nested, seen))
    return problems


@pytest.mark.usefixtures("backend_env")
def test_every_optional_string_tool_argument_treats_empty_as_omitted():
    """新增的可空字符串参数漏了声明时在这里失败：否则空串又会由处理函数各自判断。"""
    seen: set[type[BaseModel]] = set()
    problems = [
        problem
        for tool in get_tool_registry().get_all_definitions()
        if tool.args_model is not None
        for problem in _undeclared(tool.args_model, seen)
    ]
    assert problems == []


def test_empty_string_reaches_the_handler_as_none():
    """经真实准入入口：空串变成 ``None``，纯空白原样保留（对正则字段是合法输入）。"""
    base = {"pattern": "x", "path": ".", "limit": 10, "offset": 0, "context": 0}
    for raw, expected in (("", None), (" ", " "), (None, None), ("*.py", "*.py")):
        result = validate_tool_arguments({**base, "file_glob": raw}, {}, SearchContentArgs)
        assert result.ok, result.error
        assert result.arguments["file_glob"] == expected
