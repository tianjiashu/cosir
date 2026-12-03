"""工具参数校验。"""

from collections.abc import Mapping
from dataclasses import dataclass, field
from typing import Any

# jsonschema 4.x 的 py.typed 为 partial，类型不可靠；已由 mypy 全局
# ignore_missing_imports（见 pyproject.toml [tool.mypy] 与 mypy.strict.ini）覆盖，
# 无需局部 ignore。
from jsonschema import Draft202012Validator
from jsonschema.exceptions import SchemaError
from jsonschema.exceptions import ValidationError as JsonSchemaValidationError
from pydantic import BaseModel
from pydantic import ValidationError as PydanticValidationError

from app.core.tool.validation.argument_coercion import (
    ArgumentCoercion,
    coerce_tool_arguments,
)

# strict 下模型把数字 / 布尔写成了字符串（无损的如 "30" 已由宽容归一还原，到这里的是 "yes" 这类）：
# 在这一条问题后面点明该传什么；输入不是字符串时（如传了数组）不提示，免得答非所问。
_STRING_FOR_TYPE_HINTS = {
    "int_": " (pass a JSON number, not a string)",
    "float_": " (pass a JSON number, not a string)",
    "bool_": " (pass true or false, not a string)",
}


# pydantic 给校验器异常加的前缀（``ValueError`` / ``assert``），对模型只是噪声。
_VALIDATOR_PREFIXES = ("Value error, ", "Assertion failed, ")


@dataclass(frozen=True)
class ToolArgumentValidation:
    """工具参数校验结果。

    字段:
        ok: 校验是否通过。
        arguments: 校验通过后的归一化参数字典；未通过时为空字典。
        issues: 校验失败时逐条的问题（``位置: 原因``，没有位置的只写原因）；通过时为空。只写事实，
            不带标题与「怎么办」：面向模型的那句话由调用方（``call_arguments``）写一次。
        coercions: 本次校验**之前**发生的宽容归一事实（strict 白名单内，见
            ``argument_coercion``）；无归一时为空元组。仅供可观测落盘，不参与判定——
            归一后仍以 strict 校验结果为准。
        schema_invalid: 失败原因是 schema 自身非法而不是参数不合格。schema 来自进程外
            （如 MCP 服务声明）的调用方据此区分「参数错了」与「对方的 schema 坏了」。
    """

    ok: bool
    arguments: dict[str, Any] = field(default_factory=dict)
    issues: tuple[str, ...] = ()
    coercions: tuple[ArgumentCoercion, ...] = ()
    schema_invalid: bool = False

    @property
    def error(self) -> str:
        """问题清单连成一行，给日志与只需一段文字的地方。"""
        return "; ".join(self.issues)


def validate_tool_arguments(
    arguments: Any,
    schema: Mapping[str, Any],
    args_model: type[BaseModel] | None = None,
) -> ToolArgumentValidation:
    """校验模型下发的工具调用参数。

    三条路径：
    1. 传入 ``args_model`` 时，**先按白名单做输入形态适配**（``coerce_tool_arguments``，
       只还原 ``"30"``→30 这类无损形态），再用 pydantic **strict** 模型校验并归一化为
       字典；适配不改变任何校验规则，必填、范围、枚举与 ``extra="forbid"`` 仍由模型约束。
    2. 未传 ``args_model`` 且 ``schema`` 为空时，仅做「入参须为对象」检查。
    3. 未传 ``args_model`` 且 ``schema`` 非空时，用 JSON Schema（Draft 2020-12）
       校验入参；schema 自身非法也会被归一化为校验失败，不会向上抛异常。

    函数契约：无论参数非法还是 schema 自身非法，始终返回 ``ToolArgumentValidation``，
    绝不抛出，便于调度层统一转为错误观察。失败时 ``issues`` 逐条列出位置与原因：pydantic 分支一次报全，
    便于模型一次改完；JSON Schema 分支只报第一个。把数字 / 布尔写成字符串的那条问题后面点明该传什么。
    通过时 ``coercions`` 记录本次发生过的输入适配事实，供调用方落日志。

    参数:
        arguments: 模型下发的原始参数（通常为 dict / Mapping）。
        schema: JSON Schema 定义；为空或缺失时走非 schema 校验路径。
        args_model: 可选的 pydantic 模型；一旦传入即以前者为准校验并归一化入参。

    返回:
        ok=True 时 ``arguments`` 为归一化后的参数字典；ok=False 时 ``issues`` 为逐条问题。

    异常:
        无（schema 自身非法也归一化为 ok=False，不向外抛出）。

    副作用:
        无（纯函数）。
    """

    if args_model is not None:
        # 只适配输入形态（白名单内、无损），随后仍是 strict 校验唯一判定。
        adapted, coercions = coerce_tool_arguments(arguments, args_model)
        try:
            model = args_model.model_validate(adapted)
        except PydanticValidationError as exc:
            return ToolArgumentValidation(
                ok=False, issues=tuple(_pydantic_issue(err) for err in exc.errors())
            )
        return ToolArgumentValidation(
            ok=True,
            arguments=model.model_dump(),
            coercions=coercions,
        )

    if not isinstance(arguments, Mapping):
        return ToolArgumentValidation(
            ok=False,
            issues=(f"arguments must be a JSON object, not {type(arguments).__name__}",),
        )
    if not schema:
        return ToolArgumentValidation(ok=True, arguments=dict(arguments))

    try:
        # 实例的 validate 不检查 schema 本身，非法 schema 会在校验中途抛出别的异常；先查 schema，
        # 才能兑现「schema 非法也归一化为失败、不向外抛」的契约（schema 可能来自进程外，如 MCP 服务）。
        Draft202012Validator.check_schema(schema)
        Draft202012Validator(schema).validate(dict(arguments))
    except SchemaError as exc:
        return ToolArgumentValidation(
            ok=False,
            issues=(f"the tool's own parameter schema is invalid: {exc.message}",),
            schema_invalid=True,
        )
    except JsonSchemaValidationError as exc:
        # 位置写法与 pydantic 分支一致（``a.0.b``，顶层不标位置），模型看到的是同一种格式。
        where = ".".join(str(part) for part in exc.absolute_path)
        return ToolArgumentValidation(
            ok=False, issues=(f"{where}: {exc.message}" if where else exc.message,)
        )
    return ToolArgumentValidation(ok=True, arguments=dict(arguments))


def _pydantic_issue(err: Mapping[str, Any]) -> str:
    """一条 pydantic 错误 → ``位置: 原因``。

    校验器自己抛的 ``ValueError`` 被 pydantic 加上 ``Value error, `` 前缀，消息自带的句号又会和外层拼句的句号
    叠成 ``..``，两者都去掉。整个模型上的规则（跨字段校验）没有位置，消息本身点名字段，不再标 ``<root>``。
    """
    message = str(err.get("msg", "invalid value"))
    for prefix in _VALIDATOR_PREFIXES:
        message = message.removeprefix(prefix)
    message = message.rstrip(".")
    error_type = str(err.get("type", ""))
    if isinstance(err.get("input"), str):
        message += next(
            (text for prefix, text in _STRING_FOR_TYPE_HINTS.items() if error_type.startswith(prefix)),
            "",
        )
    loc = ".".join(str(part) for part in err.get("loc", ()))
    return f"{loc}: {message}" if loc else message
