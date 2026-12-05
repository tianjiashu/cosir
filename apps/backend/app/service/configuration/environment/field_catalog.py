"""环境配置中心的白名单字段目录。

``ENVIRONMENT_GROUPS`` 决定配置中心的展示分组与顺序，``ENVIRONMENT_FIELDS`` 是字段名校验与
读写的唯一白名单来源：未在此登记的环境变量既不会被读取，也不允许被写入。

本模块只承载静态元数据，不读取磁盘、不校验字段值、不感知当前进程配置与运行时状态；值的类型校验
和 ``.env`` 读写由 ``EnvironmentConfigurationService`` 承担。新增字段时其 ``group_id`` 必须已
出现在 ``ENVIRONMENT_GROUPS`` 中，否则 service 在 ``read_grouped`` 时抛出配置契约错误。
"""

from app.common.config.constant import Constant
from app.service.configuration.environment.configuration import EnvironmentField, EnvironmentGroup

ENVIRONMENT_GROUPS: tuple[EnvironmentGroup, ...] = (
    EnvironmentGroup("general", "基础配置", "控制 Agent 的通用运行行为。"),
    EnvironmentGroup("web", "网页工具", "配置网页搜索与网页抓取使用的 Firecrawl 凭证和服务地址。"),
    EnvironmentGroup(
        "browser", "浏览器", "限制内置浏览器同时打开的标签页数量；调小不会关闭已打开的标签。"
    ),
    EnvironmentGroup(
        "network",
        "网络",
        "cosir 自己发出的请求（模型、网页工具、MCP 远程服务）是否走系统代理；终端命令与内置浏览器不受影响。",
    ),
)

ENVIRONMENT_FIELDS: dict[str, EnvironmentField] = {
    "DEFAULT_LANGUAGE": EnvironmentField(
        "DEFAULT_LANGUAGE",
        "string",
        "select",
        "general",
        "默认回复语言",
        False,
        "zh",
        (("", "使用系统默认值（中文）"), ("zh", "中文"), ("en", "English")),
        "请选择默认语言",
    ),
    "MAIN_AGENT_MAX_STEPS": EnvironmentField(
        "MAIN_AGENT_MAX_STEPS",
        "integer",
        "input",
        "general",
        "主 Agent 最大步数",
        False,
        300,
        placeholder="请输入正整数",
        minimum=1,
    ),
    "AGENT_MAX_DERIVATION_DEPTH": EnvironmentField(
        "AGENT_MAX_DERIVATION_DEPTH",
        "integer",
        "input",
        "general",
        "Agent 最大派生深度",
        False,
        2,
        placeholder="请输入 1-5 的整数",
        minimum=1,
        maximum=5,
    ),
    "FIRECRAWL_API_KEY": EnvironmentField(
        "FIRECRAWL_API_KEY",
        "string",
        "password",
        "web",
        "API Key",
        True,
        None,
        placeholder="请输入 Firecrawl API Key",
    ),
    "FIRECRAWL_API_URL": EnvironmentField(
        "FIRECRAWL_API_URL",
        "string",
        "input",
        "web",
        "服务地址",
        False,
        "",
        placeholder=Constant.Web.FIRECRAWL_DEFAULT_BASE_URL,
    ),
    "USE_SYSTEM_PROXY": EnvironmentField(
        "USE_SYSTEM_PROXY",
        "boolean",
        "checkbox",
        "network",
        "使用系统代理",
        False,
        True,
        clearable=False,
    ),
    "BROWSER_MAX_TABS_PER_SESSION": EnvironmentField(
        "BROWSER_MAX_TABS_PER_SESSION",
        "integer",
        "input",
        "browser",
        "每个会话的标签上限",
        False,
        5,
        placeholder="请输入正整数",
        minimum=1,
    ),
    "BROWSER_MAX_TABS": EnvironmentField(
        "BROWSER_MAX_TABS",
        "integer",
        "input",
        "browser",
        "全部会话的标签上限",
        False,
        20,
        placeholder="请输入正整数",
        minimum=1,
    ),
}
