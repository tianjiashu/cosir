"""工具模型可见 schema 的统一生成边界。

所有工具同一种形状：封闭对象、全部属性必填、「没有值」用可空类型表达。这样有本地默认值的字段（如 ``intent``）
模型也必须显式填写，不会因为可以省略就不写。``ToolDefinition.strict`` 只决定两件事：是否让厂商用约束解码
强制这份 schema，以及是否保留取值范围类约束——

- 不开 strict（``closed_parameters_schema``）：约束原样保留，模型直接读到取值范围。
- 开 strict（``strict_parameters_schema``）：同一份 schema 要同时被 OpenAI 与 Anthropic 接受，取两家规则的
  交集，把 Anthropic 不接受的数值范围与长度约束挪进字段描述。Anthropic 另有总量上限（strict 工具个数、
  可空参数个数、语法体积），所以只给少数工具开。

两种情况下参数是否合法都由本地校验（``validation.call_arguments``）裁决，strict 只是让模型少写错结构。
"""

from openai import pydantic_function_tool
from openai.types.shared_params import FunctionParameters
from pydantic import BaseModel

# 取值本身是子 schema 的关键字，与取值是子 schema 列表的关键字；``properties`` / ``$defs`` 另算，
# 它们的键是字段名或定义名，不是 schema 注解。
_SUBSCHEMA_KEYS = ("items", "additionalProperties", "not")
_SUBSCHEMA_LIST_KEYS = ("anyOf", "oneOf", "allOf", "prefixItems")


# Anthropic 的 strict 不接受这些约束（带了整个请求 400），OpenAI 不带也接受；``minItems`` 只有 0 和 1 被接受。
_UNSUPPORTED_IN_STRICT = (
    "minimum",
    "maximum",
    "exclusiveMinimum",
    "exclusiveMaximum",
    "multipleOf",
    "minLength",
    "maxLength",
    "maxItems",
    "uniqueItems",
)


def closed_parameters_schema(args_model: type[BaseModel]) -> FunctionParameters:
    """封闭对象及全量 required：复用 SDK 生成，不自行维护转换算法。

    默认值仍服务本地调用；模型请求必须显式填写，只有可空字段允许 null。
    平台投影在此结果上收窄枚举或补充说明，再随 Session 固化。

    出口只留对模型有用的内容：
    - 模型类 docstring 不进入结果：它由 pydantic 写成定义级 description，会让开发注释
      变成模型可见文本，并与字段描述构成第二个描述源。模型可见说明只来自字段描述。
    - 判别联合（``Field(discriminator=...)``）在 pydantic 里导出成 ``oneOf`` + ``discriminator``，规整回
      ``anyOf``：OpenAI strict 不接受 ``oneOf``，``discriminator`` 映射与各分支的判别字段常量重复；
      分支靠判别字段互斥，两种写法含义相同。客户端工具契约（``export_client_tool_contract``）不经这里，原样保留。
    - pydantic 给每个字段和模型生成的 ``title``（字段名或类名的人读形式）不进入结果：它不带
      任何字段名之外的信息，全部工具加起来却有几千字符，每次请求都随工具定义发出。
    """
    parameters = pydantic_function_tool(args_model)["function"]["parameters"]
    _drop_model_level_descriptions(parameters)
    _tagged_unions_as_any_of(parameters)
    _drop_titles(parameters)
    return parameters


def strict_parameters_schema(args_model: type[BaseModel]) -> FunctionParameters:
    """OpenAI 与 Anthropic 都接受的 strict schema：在封闭形状上挪走两家不都支持的约束。

    被挪走的约束写进字段描述（模型仍看得到），是否满足由本地校验裁决。
    """
    parameters = closed_parameters_schema(args_model)
    _describe_unsupported_constraints(parameters)
    return parameters


def _describe_unsupported_constraints(schema: object) -> None:
    """就地把 strict 不支持的约束从节点上拿掉，写进该节点的描述末尾（如 ``(minimum: 1, maximum: 2000)``）。"""

    if isinstance(schema, list):
        for child in schema:
            _describe_unsupported_constraints(child)
        return
    if not isinstance(schema, dict):
        return
    # 值是 dict 的同名键是叫这个名字的业务字段（``properties`` 之外不会出现），不是约束。
    moved = {
        key: schema.pop(key)
        for key in _UNSUPPORTED_IN_STRICT
        if key in schema and not isinstance(schema[key], dict)
    }
    if schema.get("minItems") not in (None, 0, 1):
        moved["minItems"] = schema.pop("minItems")
    if moved:
        note = "(" + ", ".join(f"{key}: {value}" for key, value in moved.items()) + ")"
        description = schema.get("description")
        schema["description"] = f"{description} {note}" if isinstance(description, str) and description else note
    for key, child in schema.items():
        if key in ("properties", "$defs") and isinstance(child, dict):
            for nested in child.values():
                _describe_unsupported_constraints(nested)
        elif key in _SUBSCHEMA_KEYS or key in _SUBSCHEMA_LIST_KEYS:
            _describe_unsupported_constraints(child)


def _tagged_unions_as_any_of(schema: object) -> None:
    """就地把带 ``discriminator`` 的 ``oneOf`` 改成 ``anyOf`` 并去掉 ``discriminator``。

    只看 schema 节点；``properties`` / ``$defs`` 里叫这些名字的是字段名或定义名，按值下行即可（值才是节点）。
    """

    if isinstance(schema, list):
        for child in schema:
            _tagged_unions_as_any_of(child)
        return
    if not isinstance(schema, dict):
        return
    if isinstance(schema.get("discriminator"), dict) and "oneOf" in schema:
        del schema["discriminator"]
        schema["anyOf"] = schema.pop("oneOf")
    for key, child in schema.items():
        if key in ("properties", "$defs") and isinstance(child, dict):
            for nested in child.values():
                _tagged_unions_as_any_of(nested)
        elif key in _SUBSCHEMA_KEYS or key in _SUBSCHEMA_LIST_KEYS:
            _tagged_unions_as_any_of(child)


def _drop_model_level_descriptions(schema: dict[str, object]) -> None:
    """就地删除根对象与 ``$defs`` 条目的 ``description``。

    ``properties`` 下的字段描述不受影响：那里才是模型可见说明的唯一位置。
    """

    schema.pop("description", None)
    definitions = schema.get("$defs")
    if isinstance(definitions, dict):
        for definition in definitions.values():
            if isinstance(definition, dict):
                _drop_model_level_descriptions(definition)


def _drop_titles(schema: object) -> None:
    """就地删除每个 schema 节点自身的 ``title`` 注解。

    只沿 schema 结构下行：``properties`` 与 ``$defs`` 的键是字段名与定义名，叫 ``title`` 的业务字段
    在那里是键，不会被当成注解删掉。
    """

    if not isinstance(schema, dict):
        return
    schema.pop("title", None)
    for container in ("properties", "$defs"):
        children = schema.get(container)
        if isinstance(children, dict):
            for child in children.values():
                _drop_titles(child)
    for key in _SUBSCHEMA_KEYS:
        _drop_titles(schema.get(key))
    for key in _SUBSCHEMA_LIST_KEYS:
        children = schema.get(key)
        if isinstance(children, list):
            for child in children:
                _drop_titles(child)
