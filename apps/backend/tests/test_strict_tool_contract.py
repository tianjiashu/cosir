"""工具 schema 的统一形状、strict 声明与它的总量上限；模型输入仍能走到原有执行与等待边界。"""

import json
import re
from types import SimpleNamespace

import pytest
from jsonschema import Draft202012Validator, ValidationError
from pydantic import BaseModel, Field

from app.common.config.configuration import get_tool_registry
from app.core.tool.schemas.model_tool_schema import (
    closed_parameters_schema,
    strict_parameters_schema,
)
from app.core.tool.validation.arguments import validate_tool_arguments
from app.models.session.session_tool_surface import SessionToolSurface
from app.session_runtime.session_runtime_space import SessionRuntimeSpace
from app.tools.tool_models import TerminalWriteArgs
from app.tools.tool_models.read_file_args import ReadFileArgs

# strict 是 OpenAI 与 Anthropic 共用的一份 schema，上限取 Anthropic 的（OpenAI 没有这些上限）。
# 来源：Anthropic「Schema complexity limits」，并经实测核对（docs/plan/anthropic-native-sdk.md）。
STRICT_TOOL_LIMIT = 20
STRICT_UNION_PARAMETER_LIMIT = 16
STRICT_UNSUPPORTED_KEYWORDS = {
    "minimum", "maximum", "exclusiveMinimum", "exclusiveMaximum", "multipleOf",
    "minLength", "maxLength", "maxItems", "uniqueItems",
}  # fmt: skip
# 开 strict 的工具：参数有结构（嵌套对象、数组、枚举）、写错代价高。改这张表前先核对上面的上限，
# 并用真实模型跑一次（语法体积的上限本地算不出来）。
STRICT_TOOLS = {"execute_terminal", "ask_user", "present_deliverables", "offer_next_step", "delegate_task"}


def _union_parameters(schema) -> int:
    """用了 ``anyOf`` 或类型数组的参数个数（Anthropic 的计数口径）。"""
    if isinstance(schema, dict):
        own = int(isinstance(schema.get("type"), list) or "anyOf" in schema)
        return own + sum(_union_parameters(value) for value in schema.values())
    if isinstance(schema, list):
        return sum(_union_parameters(value) for value in schema)
    return 0


def _keywords(schema) -> set[str]:
    """schema 各节点上出现的关键字；``properties`` / ``$defs`` 的键是字段名与定义名，不算关键字。"""
    found: set[str] = set()
    if isinstance(schema, dict):
        for key, value in schema.items():
            found.add(key)
            if key in ("properties", "$defs") and isinstance(value, dict):
                for child in value.values():
                    found |= _keywords(child)
            else:
                found |= _keywords(value)
    elif isinstance(schema, list):
        for value in schema:
            found |= _keywords(value)
    return found


def _assert_strict_schema(schema):
    """测试全部导出子树，防止新增工具绕过统一 schema 出口。"""
    if isinstance(schema, dict):
        assert not {"oneOf", "patternProperties", "discriminator"}.intersection(schema)
        if schema.get("type") == "object":
            assert schema.get("additionalProperties") is False
            assert set(schema.get("required", [])) == set(schema.get("properties", {}))
        for value in schema.values():
            _assert_strict_schema(value)
    elif isinstance(schema, list):
        for value in schema:
            _assert_strict_schema(value)


_CJK = re.compile(r"[\u4e00-\u9fff]")


def _iter_property_groups(schema) -> list[dict[str, dict]]:
    """递归收集每个 ``properties`` 层级。

    按层级返回而非摊平：同一 union 的不同分支里同名字段共享语义，描述本就应当一致，
    只有同一层级内两个不同字段共用一段描述才是复制粘贴。
    """

    groups: list[dict[str, dict]] = []
    if isinstance(schema, dict):
        properties = schema.get("properties")
        if isinstance(properties, dict):
            groups.append(properties)
        for value in schema.values():
            groups.extend(_iter_property_groups(value))
    elif isinstance(schema, list):
        for value in schema:
            groups.extend(_iter_property_groups(value))
    return groups


def _is_discriminator(field_schema: dict) -> bool:
    """字段取值是否由自身表达（``const`` 或单值 ``enum``）。"""

    if "const" in field_schema:
        return True
    values = field_schema.get("enum")
    return isinstance(values, list) and len(values) == 1


@pytest.mark.usefixtures("backend_env")
def test_registered_tool_prompts_are_english_and_documented():
    """全部工具的模型可见文案：英文、非空、每个字段都有说明且互不重复。

    模型看不到实现，只看到这些文本；缺一条就少一个决策依据，多一份重复就多一处漂移。
    """

    problems: list[str] = []
    for tool in get_tool_registry().get_all_definitions():
        function = tool.to_model_tool_definition()
        description = function["description"]
        if not description or description != description.strip():
            problems.append(f"{tool.name}: 工具描述为空或含首尾空白")
        if _CJK.search(description):
            problems.append(f"{tool.name}: 工具描述含非英文文本")
        if _CJK.search(json.dumps(function["parameters"], ensure_ascii=False)):
            problems.append(f"{tool.name}: 参数 schema 含非英文文本")

        for group in _iter_property_groups(function["parameters"]):
            descriptions = []
            for field_name, field_schema in group.items():
                # 判别字段（union 的 type）：取值由 const / 单值 enum 自身表达，不另写描述。
                if _is_discriminator(field_schema):
                    continue
                # 只有 ``$ref`` 的字段（类型是另一个参数模型）：OpenAI SDK 遇到带兄弟键的 ``$ref`` 会把定义整份
                # 内联，写了描述就多一份副本、``$defs`` 里那份反而没人引用。含义由字段名与被引用定义承担，
                # 那份定义的字段在它自己的层级里照样受检。
                if field_schema.keys() == {"$ref"}:
                    continue
                text = field_schema.get("description")
                if not isinstance(text, str) or not text.strip():
                    problems.append(f"{tool.name}.{field_name}: 字段缺少描述")
                    continue
                if _CJK.search(text):
                    problems.append(f"{tool.name}.{field_name}: 字段描述含非英文文本")
                descriptions.append(text)
            duplicated = {text for text in descriptions if descriptions.count(text) > 1}
            if duplicated:
                problems.append(f"{tool.name}: 同层字段描述重复 {sorted(duplicated)}")

    assert not problems, "\n".join(problems)


def _referenced_definitions(schema: dict) -> set[str]:
    """从参数根出发能经 ``$ref`` 走到的 ``$defs`` 名（被引用的定义里再引用的也算）。"""

    definitions = schema.get("$defs", {})
    found: set[str] = set()
    pending = [{key: value for key, value in schema.items() if key != "$defs"}]
    while pending:
        node = pending.pop()
        if isinstance(node, dict):
            ref = node.get("$ref")
            if isinstance(ref, str):
                name = ref.removeprefix("#/$defs/")
                if name not in found:
                    found.add(name)
                    pending.append(definitions.get(name, {}))
            pending.extend(node.values())
        elif isinstance(node, list):
            pending.extend(node)
    return found


@pytest.mark.usefixtures("backend_env")
def test_registered_tool_schemas_reference_nested_models_instead_of_inlining_them():
    """嵌套模型只以 ``$ref`` 出现一次，不被 SDK 整份内联。

    OpenAI SDK 遇到带兄弟键的 ``$ref`` 会把定义整份抄进字段：类型直接是模型（或 Enum 类）的字段一旦写了字段
    描述就会这样，schema 照样合法，只是体积翻倍、``$defs`` 里留下没人引用的原定义（``browser_act`` 的 drag
    端点曾因此多出约 1.6k 字符）。参数模型生成的嵌套对象本应都是 ``$ref``，所以字段位置上出现带
    ``properties`` 的对象、或 ``$defs`` 里有没人引用的定义，就是被内联了。
    """

    fix = "模型类型的字段不写字段描述（含义交给字段名与被引用定义），或改成 `| None`"
    problems: list[str] = []
    for tool in get_tool_registry().get_all_definitions():
        parameters = tool.to_model_tool_definition()["parameters"]
        unreferenced = set(parameters.get("$defs", {})) - _referenced_definitions(parameters)
        if unreferenced:
            problems.append(f"{tool.name}: $defs 里没人引用 {sorted(unreferenced)}")
        for group in _iter_property_groups(parameters):
            for field_name, field_schema in group.items():
                if "properties" in field_schema:
                    problems.append(f"{tool.name}.{field_name}: 嵌套模型被内联")

    assert not problems, "\n".join(problems) + f"\n修法：{fix}"


@pytest.mark.usefixtures("backend_env")
def test_unions_of_models_are_tagged_and_exported_as_any_of():
    """多个模型的联合一律按判别字段判别，给模型的 schema 里仍是 ``anyOf``。

    普通联合校验失败时每个分支各报一遍：``browser_act`` 一个 ref 写错曾报出 26 条，真正那条埋在里面。
    判别联合只报选中分支的错误；它在 pydantic 原始 schema 里是 ``oneOf`` + ``discriminator``，由
    ``closed_parameters_schema`` 规整回 ``anyOf``（OpenAI strict 不接受 ``oneOf``）。
    """

    problems: list[str] = []
    for tool in get_tool_registry().get_all_definitions():
        raw = json.dumps(tool.args_model.model_json_schema())
        if _plain_model_unions(json.loads(raw)):
            problems.append(f"{tool.name}: 参数里有未判别的模型联合，改成 Annotated[A | B, Field(discriminator=...)]")
        exported = json.dumps(tool.to_model_tool_definition()["parameters"])
        if '"oneOf"' in exported or '"discriminator"' in exported:
            problems.append(f"{tool.name}: 给模型的 schema 带 oneOf / discriminator")
    assert not problems, "\n".join(problems)


def _plain_model_unions(schema: object) -> bool:
    if isinstance(schema, list):
        return any(_plain_model_unions(child) for child in schema)
    if not isinstance(schema, dict):
        return False
    branches = schema.get("anyOf")
    if isinstance(branches, list) and sum("$ref" in branch for branch in branches) >= 2:
        return True
    return any(_plain_model_unions(child) for child in schema.values())


@pytest.mark.usefixtures("backend_env")
def test_registered_tools_share_one_closed_shape_and_survive_session_json_snapshot():
    """开不开 strict 都是同一种形状（封闭对象、全量 required）：有本地默认值的字段模型也得显式填。"""
    definitions = get_tool_registry().get_all_definitions()
    assert {"tool_search", "ask_user", "terminal_write", "execute_terminal"} <= {
        tool.name for tool in definitions
    }
    for tool in definitions:
        function = tool.to_model_tool_definition()
        assert function["strict"] is tool.strict, tool.name
        assert json.loads(json.dumps(function)) == function
        Draft202012Validator.check_schema(function["parameters"])
        _assert_strict_schema(function["parameters"])
        assert tool.normalized().to_model_tool_definition() == function


def _schema_annotation_titles(schema) -> list[str]:
    """收集 schema 节点自身的 title 注解；``properties`` / ``$defs`` 的键是名字，不算注解。"""
    found: list[str] = []
    if isinstance(schema, dict):
        if isinstance(schema.get("title"), str):
            found.append(schema["title"])
        for key, value in schema.items():
            if key in ("properties", "$defs") and isinstance(value, dict):
                for child in value.values():
                    found.extend(_schema_annotation_titles(child))
            elif key != "title":
                found.extend(_schema_annotation_titles(value))
    elif isinstance(schema, list):
        for value in schema:
            found.extend(_schema_annotation_titles(value))
    return found


@pytest.mark.usefixtures("backend_env")
def test_registered_tool_schemas_carry_no_pydantic_titles():
    """title 只是字段名或类名的人读形式，对模型没有信息量，统一出口不发出。"""
    for tool in get_tool_registry().get_all_definitions():
        assert _schema_annotation_titles(tool.to_model_tool_definition()["parameters"]) == [], tool.name


def test_title_stripping_keeps_business_field_named_title():
    class Nested(BaseModel):
        title: str = Field(description="Business field that happens to be named title.")

    class Args(BaseModel):
        title: str = Field(description="Top-level business field named title.")
        items: list[Nested]

    schema = strict_parameters_schema(Args)
    assert _schema_annotation_titles(schema) == []
    assert schema["properties"]["title"]["description"] == "Top-level business field named title."
    assert set(schema["required"]) == {"title", "items"}
    nested = schema["$defs"]["Nested"]
    assert "title" in nested["properties"] and nested["required"] == ["title"]


def test_default_fields_are_required_in_model_request_without_changing_local_defaults():
    schema = strict_parameters_schema(ReadFileArgs)
    with pytest.raises(ValidationError):
        Draft202012Validator(schema).validate({"path": "file.py"})
    arguments = {"path": "file.py", "offset": 1, "limit": 500, "region": None}
    Draft202012Validator(schema).validate(arguments)
    result = validate_tool_arguments(arguments, schema, ReadFileArgs)
    assert result.ok
    assert result.arguments == arguments
    assert ReadFileArgs(path="file.py").offset == 1


@pytest.mark.parametrize(
    "command",
    ["echo ok", "cd /tmp && ls", "git status"],
)
def test_terminal_write_prefills_one_command_line(command):
    schema = strict_parameters_schema(TerminalWriteArgs)
    _assert_strict_schema(schema)
    raw = {"terminal_id": "s", "command": command}
    Draft202012Validator(schema).validate(raw)
    result = validate_tool_arguments(raw, schema, TerminalWriteArgs)
    assert result.ok
    assert result.arguments == raw


@pytest.mark.usefixtures("backend_env")
def test_strict_tools_fit_what_both_vendors_accept():
    """strict 的那几个工具合起来不超过 Anthropic 的总量上限，schema 里没有它不接受的约束。

    潜在缺陷：给新工具顺手开 strict，或给 strict 工具加一个可空参数，本地一切正常，
    换到 Claude 模型时整个请求 400、所有工具一起不可用。
    """
    definitions = get_tool_registry().get_all_definitions()
    strict = [tool for tool in definitions if tool.strict]
    assert {tool.name for tool in strict} == STRICT_TOOLS
    assert len(strict) <= STRICT_TOOL_LIMIT
    # 延迟工具同样占 strict 名额，而且它们的可空参数最多。
    assert not [tool.name for tool in strict if tool.deferred]
    schemas = {tool.name: tool.to_model_tool_definition()["parameters"] for tool in strict}
    unions = {name: _union_parameters(schema) for name, schema in schemas.items()}
    assert sum(unions.values()) <= STRICT_UNION_PARAMETER_LIMIT, unions
    for name, schema in schemas.items():
        assert not _keywords(schema) & STRICT_UNSUPPORTED_KEYWORDS, name
        assert all(n in (0, 1) for n in _min_items(schema)), name


def _min_items(schema) -> list[int]:
    if isinstance(schema, dict):
        own = [schema["minItems"]] if isinstance(schema.get("minItems"), int) else []
        return own + [n for value in schema.values() for n in _min_items(value)]
    if isinstance(schema, list):
        return [n for value in schema for n in _min_items(value)]
    return []


def test_strict_export_moves_unsupported_constraints_into_the_description():
    class Args(BaseModel):
        limit: int = Field(default=10, ge=1, le=200, description="Max rows.")
        tags: list[str] = Field(min_length=2, max_length=5, description="Labels.")
        name: str | None = Field(default=None, max_length=8, description="Optional name.")

    strict = strict_parameters_schema(Args)
    closed = closed_parameters_schema(Args)

    # 不开 strict：约束原样保留；开了：从节点上拿掉、写进描述，其余形状完全一样。
    assert closed["properties"]["limit"]["minimum"] == 1
    assert strict["properties"]["limit"] == {
        "type": "integer",
        "default": 10,
        "description": "Max rows. (minimum: 1, maximum: 200)",
    }
    assert strict["properties"]["tags"]["description"] == "Labels. (maxItems: 5, minItems: 2)"
    assert not _keywords(strict) & STRICT_UNSUPPORTED_KEYWORDS
    assert "(maxLength: 8)" in json.dumps(strict["properties"]["name"])
    assert set(strict["required"]) == set(closed["required"]) == {"limit", "tags", "name"}
    # 本地校验仍按参数模型裁决，不受导出形状影响。
    assert not validate_tool_arguments({"limit": 0, "tags": ["a", "b"], "name": None}, strict, Args).ok


@pytest.mark.parametrize("strict", [None, False, True])
def test_session_schema_boundary_rejects_old_snapshot_without_rewriting_it(strict):
    space = object.__new__(SessionRuntimeSpace)
    function = {"name": "read_file", "parameters": strict_parameters_schema(ReadFileArgs)}
    if strict is not None:
        function["strict"] = strict
    original = json.loads(json.dumps(function))
    space.current_task = SimpleNamespace(tool_surface=SessionToolSurface(schemas=[function]))
    if strict is not None:
        assert space.session_tool_schemas == (original,)
        assert space.session_tool_schemas[0] is not function
    else:
        with pytest.raises(ValueError, match="strict"):
            _ = space.session_tool_schemas
    assert function == original


def test_invalid_server_schema_is_reported_separately_from_bad_arguments() -> None:
    """schema 自身非法时归一化为失败并标明原因，不向外抛：schema 可能来自进程外（如 MCP 服务）。"""

    broken = validate_tool_arguments({"x": 1}, {"type": "not-a-type"})
    wrong = validate_tool_arguments({}, {"type": "object", "required": ["x"]})

    assert (broken.ok, broken.schema_invalid) == (False, True)
    assert (wrong.ok, wrong.schema_invalid) == (False, False)
