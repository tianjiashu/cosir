"""后端应用的运行时配置（类级静态命名空间）。

这些运行期配置作为 ``Settings`` 类的类级静态属性存在，由 ``Settings.load`` 在进程启动时
填充一次，之后所有模块通过 ``from app.config.settings import Settings`` 后静态读取
（如 ``Settings.DEFAULT_LANGUAGE``），配置对象不再被到处传递。

设计边界：
- 本模块只承载**运行期可由环境变量 / ``.cosir/.env`` 覆盖**的进程级配置（默认回复语言、
  可观测性集成参数），以及需要保密的集成凭据。**环境变量名与类字段名
  完全同名**（如 ``DEFAULT_LANGUAGE``），不加应用前缀，避免两套命名漂移。模型相关配置不在
  此处，统一收敛到 ``app.core.agents.model_settings``。
- **不可变、无需按环境覆盖的数值上限不在此处**：系统提示词预算、工具输出与并发上限、
  Web 限额、日志轮转等固定值统一收敛到 ``app.config.constant.Constant`` 的对应域；判定标准
  是「是否存在真实的按环境覆盖需求」，不是数值大小。
- 进程固定路径（数据根 / 日志目录 / 主库与运行期缓存 文件）不在此定义，唯一事实源为
  ``app.common.path.system_cosir``；``Settings.load`` 会触发其 ``reset`` 与环境变量对齐。
- 保留下来的配置全进程共享、启动后只读；测试需临时改值时经 ``monkeypatch.setattr``（自动还原）。
  主 Agent 的单轮最大步数由 ``MAIN_AGENT_MAX_STEPS`` 环境配置加载到这里，再注入主 Agent
  profile；子 Agent 的 ``max_steps`` 仍由各自 Agent profile 配置提供。
"""

import os
from io import StringIO
from typing import ClassVar

from dotenv import dotenv_values

from app.common.path import system_cosir as paths
from app.service.configuration import file_store


class Settings:
    """后端运行时配置（类级静态属性，进程级单例命名空间）。

    配置作为类级静态属性存在，由 ``Settings.load`` 在进程启动时填充一次，之后所有模块通过
    ``Settings.DEFAULT_LANGUAGE`` 等静态读取，不实例化、不传递 ``Settings`` 对象。

    职责边界：
        - 负责：进程级运行配置的定义、加载（含 ``.env`` 覆盖）与校验；测试临时改值由调用方
          经 ``monkeypatch.setattr`` 完成，本类不提供覆盖入口。
        - 不负责：不可变静态常量（见 ``app.config.constant.Constant``）、模型相关配置
          （见 ``app.core.agents.model_settings``）、进程固定路径（见
          ``app.common.path.system_cosir``）、
          任何业务读写。
    """

    # --- 类级静态配置（进程启动后由 ``Settings.load`` 填充，之后只读） ---
    # 职责边界提醒：**不可变、且无需按环境覆盖的固定值不在这里**——数值上限、超时、计数、
    # 预算等已收敛到 ``app.config.constant.Constant`` 的对应域（LLM 请求参数、系统提示词预算、
    # 工具输出/并发上限、Web 超时与限额、日志轮转参数）。本类只保留「运行期可由环境变量 /
    # ``.cosir/.env`` 覆盖」的配置，以及需要保密的集成参数。

    # 面向用户的默认回复语言（如 zh / en）：作为全局配置，统一驱动系统提示词与运行时
    # 上下文；需要本地化覆盖时经同名环境变量 ``DEFAULT_LANGUAGE`` 注入。
    DEFAULT_LANGUAGE: ClassVar[str] = "zh"

    # 主 Agent 的单轮执行预算：保存环境配置后会重载主 Agent profile，下一轮新 Run 使用新值。
    MAIN_AGENT_MAX_STEPS: ClassVar[int] = 300

    # Agent 派生（委派、fork）的最大深度：深度达到它的 Session 创建时不给派生工具
    # （``core.tool.multi_agent.session_tool_scope``）。只影响之后新建的 Session，已建出的 Session 工具面不变。
    AGENT_MAX_DERIVATION_DEPTH: ClassVar[int] = 2

    # 内置浏览器的标签上限：每个 Session 与全进程。宿主不存配置，后端每次请求新建标签时随参数带过去，
    # 所以保存配置后下一次工具调用即生效；调小不关闭已有标签。
    BROWSER_MAX_TABS_PER_SESSION: ClassVar[int] = 5
    BROWSER_MAX_TABS: ClassVar[int] = 20

    # Firecrawl（web_search / web_fetch 的服务）：Key 与自建服务地址，两者都空即未配置。客户端每次请求现读，
    # 所以在配置中心保存后下一次调用即生效。
    FIRECRAWL_API_KEY: ClassVar[str] = ""
    FIRECRAWL_API_URL: ClassVar[str] = ""
    # 后端对外请求是否走系统代理（配置页「网络」）；代理怎么用只在 ``common/http_proxy`` 决定。
    USE_SYSTEM_PROXY: ClassVar[bool] = True

    # 记录由系统配置文件注入的值，使配置中心能够与桌面宿主/启动器提供的进程环境区分。
    _LOADED_ENV_VALUES: ClassVar[dict[str, str]] = {}

    @staticmethod
    def _load_env_file() -> None:
        """从系统级 ``.cosir/.env`` 加载未显式设置的环境变量。

        配置文件位置完全由 ``app.common.path.system_cosir.env_file()``
        决定（``<数据根>/.cosir/.env``），本方法
        不接受路径参数，避免出现第二套位置口径。

        返回:
            无。

        异常:
            OSError: 当 env 文件存在但无法读取时抛出。

        副作用:
            将系统级 ``.cosir/.env`` 中的键值对写入当前进程环境，但不会覆盖不是本文件写入的环境变量；
            同时记录本次由文件注入的键，下次加载时文件里没有了的就撤回，避免旧文件值粘住。

        先读完文件、算好差异再一次改环境，不「先撤回、读文件、再补回」：别的线程（MCP 连接指纹、工具）随时在读
        ``os.environ``，中间那段窗口里变量会短暂消失（配置页每保存一次都会重新加载）。
        """

        previous = dict(Settings._LOADED_ENV_VALUES)
        env_file = paths.env_file()
        content = (
            file_store.read_text(env_file, root=paths.SYSTEM_COSIR_DIR) if env_file.exists() else ""
        )
        loaded: dict[str, str] = {}
        for key, value in dotenv_values(stream=StringIO(content)).items():
            if value is None:
                continue
            # 进程环境里已有、又不是上次由文件写入的值（用户在 shell 里显式设置的）：不覆盖。
            owned = key in previous and os.environ.get(key) == previous[key]
            if key not in os.environ or owned:
                os.environ[key] = value
                loaded[key] = value
        for key, value in previous.items():
            if key not in loaded and os.environ.get(key) == value:
                os.environ.pop(key, None)
        Settings._LOADED_ENV_VALUES = loaded

    @classmethod
    def is_file_loaded_value(cls, name: str) -> bool:
        """判断当前环境值是否由本次 Settings 加载从配置文件注入。"""

        return name in cls._LOADED_ENV_VALUES

    @staticmethod
    def _env_positive_int(name: str, default: int) -> int:
        """读取必须为正整数的环境变量。

        参数:
            name: 环境变量名。
            default: 未设置时使用的默认值。

        返回:
            解析后的正整数。

        异常:
            ValueError: 变量不是整数或小于等于零。

        副作用:
            读取进程环境变量。
        """

        value = os.environ.get(name)
        if value is None:
            return default
        try:
            parsed = int(value.strip())
        except ValueError as exc:
            raise ValueError(f"{name} must be a positive integer") from exc
        if parsed <= 0:
            raise ValueError(f"{name} must be a positive integer")
        return parsed

    @classmethod
    def load(cls) -> None:
        """加载默认配置与本地 env 覆盖，填充类级静态属性。

        进程启动时调用一次（``__main__.py`` 与 ``app.py`` 的 lifespan 均会调用）；模块导入时
        亦会调用一次，使未显式启动的单元测试也能拿到按环境推导出的默认路径。不接受路径参数：
        配置文件来源与全部固定路径都由 ``app.common.path.system_cosir`` 决定。

        返回:
            无。

        异常:
            ValueError: ``MAIN_AGENT_MAX_STEPS``、``AGENT_MAX_DERIVATION_DEPTH`` 或浏览器标签上限
                不是正整数时抛出。

        副作用:
            加载系统 ``.cosir/.env`` 到进程环境；覆盖本类全部静态属性；经 ``paths.reset``
            按当前环境重新对齐固定路径（数据根 / 日志目录 / 主业务库与运行期缓存 文件）。
        """
        cls._load_env_file()
        # 固定路径唯一事实源在 ``app.common.path.system_cosir``：加载 .env 后按环境重新对齐，使
        # 系统 ``.cosir/.env`` 中的运行配置在此阶段生效；路径根由桌面宿主注入。
        paths.reset()
        # 环境变量名与类字段名同名（见模块 docstring）：读取的键即字段本身，无前缀映射。
        cls.DEFAULT_LANGUAGE = os.environ.get("DEFAULT_LANGUAGE", "zh").strip().lower()
        cls.MAIN_AGENT_MAX_STEPS = cls._env_positive_int("MAIN_AGENT_MAX_STEPS", 300)
        cls.AGENT_MAX_DERIVATION_DEPTH = cls._env_positive_int("AGENT_MAX_DERIVATION_DEPTH", 2)
        cls.BROWSER_MAX_TABS_PER_SESSION = cls._env_positive_int("BROWSER_MAX_TABS_PER_SESSION", 5)
        cls.BROWSER_MAX_TABS = cls._env_positive_int("BROWSER_MAX_TABS", 20)
        cls.FIRECRAWL_API_KEY = os.environ.get("FIRECRAWL_API_KEY", "").strip()
        cls.FIRECRAWL_API_URL = os.environ.get("FIRECRAWL_API_URL", "").strip()
        # 关掉即后端对外请求全部直连（见 ``common/http_proxy``）；只认明确的否定写法，其余（含未设置）都算开。
        cls.USE_SYSTEM_PROXY = os.environ.get("USE_SYSTEM_PROXY", "true").strip().lower() not in {
            "0",
            "false",
            "no",
            "off",
        }
