"""依赖方向守卫：浏览器运行时不依赖浏览器工具、传输层与 API。

浏览器工具与应用层（Session 删除、lifespan、HTTP）调运行时，反过来不行；运行时经 ``app.service.depends`` 取进程
单例是本仓惯例，不在禁止之列。扫描包含函数内的延迟导入。

运行时在工具包里面，导入它会先执行外层两个 ``__init__``：它们只要转出工具，应用层就会连带加载整套工具，所以也在这里
核对它们什么都不导入。
"""

import ast
from pathlib import Path

_CLIENT_TOOLS_DIR = Path(__file__).resolve().parents[1] / "app" / "tools" / "client_tools"
_RUNTIME_DIR = _CLIENT_TOOLS_DIR / "browser" / "runtime"
_BROWSER = "app.tools.client_tools.browser"
_RUNTIME = f"{_BROWSER}.runtime"
_FORBIDDEN = (
    _BROWSER,
    "app.tools.client_tools.client_tool",
    "app.tools.tool_handler",
    "app.assistant_transport",
    "app.api",
)


def _imports(path: Path) -> list[tuple[int, str]]:
    return [
        (node.lineno, module)
        for node in ast.walk(ast.parse(path.read_text(encoding="utf-8")))
        for module in (
            [alias.name for alias in node.names]
            if isinstance(node, ast.Import)
            else [node.module]
            if isinstance(node, ast.ImportFrom) and node.module and node.level == 0
            else []
        )
    ]


def _under(module: str, prefix: str) -> bool:
    return module == prefix or module.startswith(prefix + ".")


def test_browser_runtime_does_not_import_tools_or_transport() -> None:
    paths = sorted(_RUNTIME_DIR.rglob("*.py"))
    assert paths, "浏览器运行时不在预期目录，守卫没有扫到任何文件"
    violations = [
        f"{path.name}:{line} imports {module}"
        for path in paths
        for line, module in _imports(path)
        if not _under(module, _RUNTIME) and any(_under(module, prefix) for prefix in _FORBIDDEN)
    ]
    assert violations == []


def test_enclosing_packages_import_nothing() -> None:
    for package in (_CLIENT_TOOLS_DIR, _CLIENT_TOOLS_DIR / "browser"):
        assert _imports(package / "__init__.py") == []
