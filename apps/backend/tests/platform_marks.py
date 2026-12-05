"""测试里与宿主平台有关的唯一写法：切换平台的夹具、按真实平台跳过的标记、平台敏感测试的标记。

- 模拟另一个平台：请求夹具 ``use_platform``，调用 ``use_platform("win32")`` 把 ``HostPlatform.current()``
  切到该平台（用例结束自动恢复）；已经拿着 ``monkeypatch`` 的辅助函数用 ``switch_platform``。只该走纯写法
  事实（路径写法、大小写口径、参数模型选型）；打开句柄、发信号这类机制在非真实平台上会抛
  ``NotImplementedError``。纯规则也可以直接问 ``HostPlatform.of(...)``。
- 只在某些真实平台上跑：``@only_on("win32")`` / ``@skip_on("win32")``，按 ``HostPlatform.native()`` 判断，
  不受夹具影响。它们自带 ``cross_platform``：按真实平台跳过的测试只在 Linux 上跑等于没测，不靠手工补标。
  函数、类装饰与 ``pytestmark = skip_on(...)`` 都成立；与别的标记并列时展开：
  ``pytestmark = [*skip_on(...), pytest.mark.usefixtures(...)]``。
- ``cross_platform``：在 Windows 与 macOS CI 上也要跑的平台敏感测试（``.github/workflows/desktop-host.yml``
  按 ``-m cross_platform`` 选取，Linux 跑全量）。用 ``pytestmark = cross_platform`` 标整个模块。用到真实平台
  机制（``HostPlatform.native()`` 等）的测试漏标时由守卫 ``test_cross_platform_coverage_guard`` 报出。

不改全局 ``sys.platform``、不替换模块里的 ``sys`` / ``platform``：那样只骗过一部分代码（守卫
``test_host_platform_guard``）。
"""

from __future__ import annotations

import os
from collections.abc import Callable, Iterator
from typing import TypeVar

import pytest

from app.host_platform.host_platform import HostPlatform, PlatformId

cross_platform = pytest.mark.cross_platform

_Target = TypeVar("_Target")


class PlatformGate(list[pytest.MarkDecorator]):
    """按真实平台跳过的标记，连同 ``cross_platform``。

    是 list：pytest 读 ``pytestmark`` 时接受标记列表（不接受别的可迭代对象）；可调用：当装饰器用时把每个
    标记依次挂到函数或类上。
    """

    def __call__(self, target: _Target) -> _Target:
        for mark in self:
            mark(target)  # 标记记在对象自己的 ``pytestmark`` 上，返回的就是同一个对象
        return target


def only_on(*platforms: PlatformId, reason: str) -> PlatformGate:
    """只在列出的真实平台上运行。"""

    return PlatformGate(
        [
            cross_platform,
            pytest.mark.skipif(HostPlatform.native().id not in platforms, reason=reason),
        ]
    )


def skip_on(*platforms: PlatformId, reason: str) -> PlatformGate:
    """在列出的真实平台上跳过。"""

    return PlatformGate(
        [cross_platform, pytest.mark.skipif(HostPlatform.native().id in platforms, reason=reason)]
    )


def requires_posix_permissions(reason: str = "需要 POSIX 非 root 的目录权限语义") -> PlatformGate:
    """只在 POSIX 上、且不以 root 运行时执行：root 绕过目录权限位，Windows 没有这套权限位。"""

    skip = HostPlatform.native().windows or os.geteuid() == 0
    return PlatformGate([cross_platform, pytest.mark.skipif(skip, reason=reason)])


def switch_platform(monkeypatch: pytest.MonkeyPatch, platform_id: PlatformId) -> HostPlatform:
    """让 ``HostPlatform.current()`` 返回该平台单例，随 ``monkeypatch`` 撤销；供拿着 monkeypatch 的辅助函数用。"""

    platform = HostPlatform.of(platform_id)
    monkeypatch.setattr(HostPlatform, "_current", platform)
    return platform


@pytest.fixture
def use_platform(monkeypatch: pytest.MonkeyPatch) -> Iterator[Callable[[PlatformId], HostPlatform]]:
    """返回切换函数：``use_platform("win32")`` 让 ``HostPlatform.current()`` 返回 Windows 单例。"""

    yield lambda platform_id: switch_platform(monkeypatch, platform_id)
