"""守卫：用到真实平台机制的测试必须带 ``cross_platform``，否则 Windows 与 macOS CI 不跑它。

为什么守：CI 在 Windows / macOS 上只跑 ``-m cross_platform``（Linux 跑全量）。按真实平台分支或跳过的测试
漏了这个标记，就只在 Linux 上跑——``@only_on("darwin")`` 的用例从来没被执行过，「Windows 才走的分支」从来
没被验证过，而且不会有任何报错。``only_on`` / ``skip_on`` 已自带该标记（``tests/platform_marks``），这里守
其余写法：测试（或它用到的本模块辅助函数、夹具、模块级变量）读 ``HostPlatform.native()``，或用
``tests.process_tree_support`` 观察真实进程树。

怎么判：先用 AST 在每个 ``tests/test_*.py`` 里找出依赖真实平台的测试（按本模块的名字传递：辅助函数、夹具
参数名、模块级变量），再导入模块读 pytest 实际挂上的标记（模块 ``pytestmark``、类、函数三处），按 pytest 的
口径判定是否被 ``cross_platform`` 覆盖，不重写一遍装饰器语义。

不在范围：``tests.terminal_test_support`` 用真实平台只为定位本机构建的 worker 二进制（文件名后缀），用它的
测试并不因此依赖平台；模块外 conftest 的夹具。按文件系统探测（如「建了 ``Project`` 后 ``project`` 是否存在」）
这类机器识别不了的写法，靠改成 ``skip_on`` / ``HostPlatform`` 事实收口。
"""

from __future__ import annotations

import ast
import importlib
from pathlib import Path
from types import ModuleType

from tests.platform_marks import cross_platform, only_on, skip_on

_TESTS = Path(__file__).resolve().parent
# 从这些测试支撑模块导入的名字都算真实平台机制（整个模块就是观察真实进程的手段）。
_NATIVE_SUPPORT_MODULES = frozenset({"tests.process_tree_support"})
_GATES = frozenset({"only_on", "skip_on"})
_MARK = "cross_platform"


def _names_in(node: ast.AST) -> set[str]:
    """节点里读到的名字，加上函数参数名（测试经参数名用到夹具）。"""

    names: set[str] = set()
    for child in ast.walk(node):
        if isinstance(child, ast.Name):
            names.add(child.id)
        elif isinstance(child, ast.arg):
            names.add(child.arg)
    return names


def _reads_native(node: ast.AST) -> bool:
    return any(
        isinstance(child, ast.Attribute)
        and child.attr == "native"
        and isinstance(child.value, ast.Name)
        and child.value.id == "HostPlatform"
        for child in ast.walk(node)
    )


def _defined_names(statement: ast.stmt) -> list[str]:
    if isinstance(statement, ast.FunctionDef | ast.AsyncFunctionDef | ast.ClassDef):
        return [statement.name]
    if isinstance(statement, ast.Assign):
        return [
            name.id
            for target in statement.targets
            for name in ast.walk(target)
            if isinstance(name, ast.Name)
        ]
    if isinstance(statement, ast.AnnAssign) and isinstance(statement.target, ast.Name):
        return [statement.target.id]
    return []


def platform_dependent_tests(source: str) -> list[str]:
    """返回依赖真实平台的测试，形如 ``test_x`` 或 ``TestY::test_x``。"""

    tree = ast.parse(source)
    tainted = set(_GATES)
    for statement in tree.body:
        if isinstance(statement, ast.ImportFrom) and statement.module in _NATIVE_SUPPORT_MODULES:
            tainted.update(alias.asname or alias.name for alias in statement.names)

    def depends(node: ast.AST) -> bool:
        return _reads_native(node) or bool(_names_in(node) & tainted)

    module_wide = False
    changed = True
    while changed:
        changed = False
        for statement in tree.body:
            if isinstance(statement, ast.Import | ast.ImportFrom) or not depends(statement):
                continue
            defined = _defined_names(statement)
            if not defined:
                # 模块级的分支、调用等：影响整个模块里的测试。
                changed |= not module_wide
                module_wide = True
            elif not set(defined) <= tainted:
                tainted.update(defined)
                changed = True

    found: list[str] = []
    for statement in tree.body:
        if isinstance(
            statement, ast.FunctionDef | ast.AsyncFunctionDef
        ) and statement.name.startswith("test"):
            if module_wide or statement.name in tainted:
                found.append(statement.name)
        elif isinstance(statement, ast.ClassDef) and statement.name.startswith("Test"):
            methods = [
                item
                for item in statement.body
                if isinstance(item, ast.FunctionDef | ast.AsyncFunctionDef)
                and item.name.startswith("test")
            ]
            rest = [
                *statement.decorator_list,
                *statement.bases,
                *(item for item in statement.body if item not in methods),
            ]
            class_wide = module_wide or any(depends(node) for node in rest)
            found.extend(
                f"{statement.name}::{method.name}"
                for method in methods
                if class_wide or depends(method)
            )
    return found


def _mark_names(owner: object) -> set[str]:
    # pytest 的存放约定：``pytestmark`` 是标记或标记列表；类只看自己声明的。
    raw = (
        vars(owner).get("pytestmark", [])
        if isinstance(owner, type)
        else getattr(owner, "pytestmark", [])
    )
    return {mark.name for mark in (raw if isinstance(raw, list) else [raw])}


def _covered(module: ModuleType, test: str) -> bool:
    owners: list[object] = [module]
    target: object = module
    for part in test.split("::"):
        target = vars(target)[part]
        owners.append(target)
    return any(_MARK in _mark_names(owner) for owner in owners)


def test_platform_dependent_tests_run_on_every_platform() -> None:
    missing: list[str] = []
    for path in sorted(_TESTS.glob("test_*.py")):
        tests = platform_dependent_tests(path.read_text(encoding="utf-8"))
        if not tests:
            continue
        module = importlib.import_module(f"tests.{path.stem}")
        missing.extend(f"tests/{path.name}::{test}" for test in tests if not _covered(module, test))
    assert not missing, (
        "这些测试依赖真实平台却没有 cross_platform，Windows / macOS CI 不会跑它们；"
        "用 only_on / skip_on（自带标记）或标 cross_platform：\n"
        + "\n".join(f"  {item}" for item in missing)
    )


def test_guard_traces_platform_dependence_through_the_module() -> None:
    source = "\n".join(
        [
            "from tests.process_tree_support import alive",
            "WINDOWS = HostPlatform.native().windows",
            "def helper():",
            "    return WINDOWS",
            "@pytest.fixture",
            "def shell():",
            "    return helper()",
            "def test_direct():",
            "    if HostPlatform.native().windows: pytest.skip('x')",
            "def test_through_fixture(shell): ...",
            "def test_through_support(): alive(1)",
            "def test_pure(use_platform): use_platform('win32')",
            "class TestGroup:",
            "    def test_method(self): helper()",
            "    def test_plain(self): ...",
        ]
    )
    assert platform_dependent_tests(source) == [
        "test_direct",
        "test_through_fixture",
        "test_through_support",
        "TestGroup::test_method",
    ]
    module_wide = "if HostPlatform.native().windows:\n    X = 1\ndef test_a(): ...\n"
    assert platform_dependent_tests(module_wide) == ["test_a"]


@only_on("darwin", "linux", "win32", reason="三个平台都跑")
def _gated_function() -> None: ...


@skip_on("linux", reason="示例")
class _GatedClass:
    pass


@cross_platform
def test_platform_gates_carry_cross_platform_in_every_written_form() -> None:
    """``only_on`` / ``skip_on`` 当函数装饰器、类装饰器与 ``pytestmark`` 用时都带上 ``cross_platform``。"""

    assert {"cross_platform", "skipif"} <= _mark_names(_gated_function)
    assert {"cross_platform", "skipif"} <= _mark_names(_GatedClass)
    module = ModuleType("gated")
    module.pytestmark = skip_on("win32", reason="示例")  # type: ignore[attr-defined]
    assert isinstance(module.pytestmark, list)  # pytest 只认 list 形态的 pytestmark
    assert {"cross_platform", "skipif"} <= _mark_names(module)
