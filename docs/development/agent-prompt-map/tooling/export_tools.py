"""从真实工具注册表导出发给模型的工具定义（只读导入后端，不改业务代码）。

必须用后端虚拟环境、在 `apps/backend` 下运行，并把 `CODING_AGENT_DATA_DIR` 指向一个临时目录
（注册表装配会初始化存储，不能碰真实数据）。由 `drift_check.py` 负责拉起，不单独调用。

用法：python export_tools.py <输出 json>     另写 <输出主名>.windows.json（execute_terminal 的 Windows 参数）
"""

import inspect
import json
import sys
from pathlib import Path

from app.common.config import configuration
from app.core.tool.schemas.model_tool_schema import strict_parameters_schema
from app.storage.store_engines import init_storage
from app.tools.tool_models.terminal.execute_terminal_args import WindowsExecuteTerminalArgs
from app.tools.tool_registration import build_tool_registry

REPO = Path(__file__).resolve().parents[4]


def _relative(path: str) -> str:
    return str(Path(path).resolve().relative_to(REPO))


def main(out: Path) -> None:
    init_storage()
    configuration.set_agent_registry(configuration.build_agent_registry())
    registry = build_tool_registry()
    tools = []
    for name in registry.get_all_tool_names():
        definition = registry.get_tool_definition(name)
        args = definition.args_model
        tools.append({
            "name": definition.name,
            "deferred": definition.deferred,
            "strict": definition.strict,
            "args_model_src": _relative(inspect.getsourcefile(args)),
            "handler_src": _relative(inspect.getsourcefile(definition.handler)),
            "model_def": definition.to_model_tool_definition(),
        })
    out.write_text(json.dumps(tools, ensure_ascii=False, indent=1))
    windows = out.with_name(out.stem + ".windows.json")
    windows.write_text(json.dumps(strict_parameters_schema(WindowsExecuteTerminalArgs), ensure_ascii=False, indent=1))


if __name__ == "__main__":
    main(Path(sys.argv[1]))
