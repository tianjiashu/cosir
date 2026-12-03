"""测试用的命令作业替身与投递替身：按 ``CommandJob`` 的鸭子类型登记进 ``command_results``，不起线程、不跑命令。"""

from __future__ import annotations

from collections.abc import Callable
from typing import Any

import pytest

from app.core.workflow.cancel.stop_cause import StopCause
from app.tools.tool_handler.terminal.background_result_delivery import BackgroundResultDelivery
from app.tools.tool_handler.terminal.command_conclusion import CommandConclusion
from app.tools.tool_handler.terminal.command_job import JobCallback

DONE = CommandConclusion("exited", "[exit_code=0]")
CANCELLED = CommandConclusion("cancelled", "[cancelled]")


def patch_enqueue(monkeypatch: pytest.MonkeyPatch, fake: Callable[..., Any]) -> None:
    """把回投写队列这一步换成 ``fake(session_id, tool_call_id, conclusion)``；异常照样由投递收敛。"""

    def enqueue(self: BackgroundResultDelivery, conclusion: CommandConclusion) -> None:
        fake(self.session_id, self.tool_call_id, conclusion)

    monkeypatch.setattr(BackgroundResultDelivery, "_enqueue", enqueue)


class FakeCommandJob:
    """``stop`` 默认像真实命令一样以取消结论收尾（同步交付，便于断言）；``finish`` 交付任意结论。

    ``on_stop`` 用来观察停止；``finish_on_stop=False`` 模拟停不下来、迟迟不交付的作业。
    """

    def __init__(
        self,
        on_stop: Callable[[], None] | None = None,
        *,
        finish_on_stop: bool = True,
        cancelled: CommandConclusion = CANCELLED,
    ) -> None:
        self.stops = 0
        self._on_stop = on_stop
        self._finish_on_stop = finish_on_stop
        self._cancelled = cancelled
        self._conclusion: CommandConclusion | None = None
        self._callbacks: list[JobCallback] = []

    def stop(self, cause: StopCause) -> None:
        self.stops += 1
        try:
            if self._on_stop is not None:
                self._on_stop()
        finally:
            # 观察钩子抛错也照样收尾：真实作业的结论由命令线程交付，不受停止回调影响。
            if self._finish_on_stop:
                self.finish(self._cancelled.stopped(cause))

    def finish(self, conclusion: CommandConclusion) -> None:
        if self._conclusion is not None:
            return
        self._conclusion = conclusion
        callbacks, self._callbacks = self._callbacks, []
        for callback in callbacks:
            callback(conclusion)

    def on_done(self, callback: JobCallback) -> None:
        if self._conclusion is None:
            self._callbacks.append(callback)
            return
        callback(self._conclusion)

    def wait(self, timeout: float | None) -> CommandConclusion | None:
        return self._conclusion
