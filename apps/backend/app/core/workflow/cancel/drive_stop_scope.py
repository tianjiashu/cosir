"""驱动停止作用域：驱动在事件循环上等待时，Session 停止信号当场打断这段等待。

为什么需要：停止信号原先只能现读，驱动只能在等待返回后检查。模型沉默思考或迟迟不回响应头时，
等待可能几十秒不返回，用户点了停止却停不下来。

为什么用打断本 task 而不是另开 task 赛跑：模型流的读取与关闭必须在同一个 task 里（httpx / anyio 的取消
作用域要求进出同 task），另开 task 读下一帧会让关流落到别的 task 上。机制照搬 ``asyncio.timeout``：
打信号时 ``task.cancel()``，退出时 ``uncancel()`` 认领这次取消并转成 ``RunStopped``；外部取消（进程关闭）
原样上浮。

打断落在哪个 await 上由时机决定：落在 SDK 收尾关流上时关流被截断，连接被丢弃而不是放回连接池，代价只是
一条连接；打断只发一次，被打断后的关流不会再被打断。

调用方只把「等外部」的那一小段放进来：作用域里不能有 ``asyncio.to_thread`` 写库——打断只撤销 await，
线程照跑，会与随后的取消落定并发写同一批事实。
"""

from __future__ import annotations

import asyncio
import enum
import time
from collections.abc import Callable
from types import TracebackType
from typing import Self

from app.common.config.logging.logger import log
from app.core.workflow.cancel.run_cancellation_registry import cancellation_registry
from app.core.workflow.nodes.node_outcome import RunStopped


class _State(enum.Enum):
    CREATED = "created"
    ENTERED = "entered"
    INTERRUPTING = "interrupting"
    EXITED = "exited"


class DriveStopScope:
    """一段可被 Session 停止信号打断的等待；一次性使用，只能在驱动所在的 task 里进入。

    进入时已有信号直接抛 ``RunStopped``，不开始等待；正常退出时再看一次信号（最后一次挂起之后才到的
    信号还没来得及打断），有就抛 ``RunStopped``。等待里自己抛的异常（超时、网络失败）原样上浮。
    """

    def __init__(self, session_id: int, waiting: str) -> None:
        self._session_id = session_id
        # 被打断的是什么等待，只进日志。
        self._waiting = waiting
        self._state = _State.CREATED
        self._task: asyncio.Task[object] | None = None
        self._cancelling = 0
        self._started = 0.0
        self._unsubscribe: Callable[[], None] | None = None

    async def __aenter__(self) -> Self:
        task = asyncio.current_task()
        if task is None:
            raise RuntimeError("DriveStopScope 只能在 task 里使用")
        self._task = task
        self._cancelling = task.cancelling()
        self._started = time.monotonic()
        # 先订阅再现读：两步之间到达的信号要么被现读看到，要么叫醒回调。
        self._unsubscribe = cancellation_registry.subscribe(self._session_id, self._interrupt)
        self._state = _State.ENTERED
        if cancellation_registry.is_cancelled(self._session_id):
            self._close()
            raise RunStopped()
        return self

    async def __aexit__(
        self,
        exc_type: type[BaseException] | None,
        exc: BaseException | None,
        tb: TracebackType | None,
    ) -> None:
        interrupted = self._state is _State.INTERRUPTING
        self._close()
        task = self._task
        assert task is not None
        if interrupted:
            # 回调只在本 task 挂起于作用域内时运行，所以取消已抛进等待里；外部取消也在途时让它上浮。
            if task.uncancel() > self._cancelling:
                return None
            self._log()
            raise RunStopped() from exc
        if exc_type is None and cancellation_registry.is_cancelled(self._session_id):
            raise RunStopped()
        return None

    def _interrupt(self) -> None:
        """打信号时在循环上被叫醒：仍在等、且没有外部取消在途时打断本 task。

        外部取消在途（进程关闭）时不再补一次：那会打断 SDK 正在进行的关流。
        """
        task = self._task
        if self._state is not _State.ENTERED or task is None or task.cancelling() > self._cancelling:
            return
        self._state = _State.INTERRUPTING
        task.cancel()

    def _close(self) -> None:
        self._state = _State.EXITED
        if self._unsubscribe is not None:
            self._unsubscribe()
            self._unsubscribe = None

    def _log(self) -> None:
        log.info(
            "drive_stop_interrupted",
            extra={
                "msg": "Session 停止信号打断了驱动中的等待",
                "data": {
                    "session_id": self._session_id,
                    "waiting": self._waiting,
                    "waited_ms": round((time.monotonic() - self._started) * 1000),
                },
            },
        )
