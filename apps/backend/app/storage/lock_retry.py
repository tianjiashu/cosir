"""主库写入遇到 SQLite 锁冲突时的有限重试。

只给「没有人在旁边看着」的一次性写入用：Run 之外的结论回投与派生汇报，写失败没有调用方能看见、重试，
等的一方就一直挂着。HTTP 命令与工具内的写入不用它：失败会变成 500 或工具错误，有人看得见。

每次尝试本身已带连接级的 ``busy_timeout``（``engine_cache``），这里补的是更长的冲突（另一个写者持锁超过
它）。只认锁冲突：别的错误重试也不会好，原样抛给调用方收敛。被重试的写入必须是一个整体事务——锁冲突时
SQLite 回滚了整笔写入，重试不会重复写。
"""

from __future__ import annotations

import sqlite3
import time
from collections.abc import Callable
from typing import TypeVar

from sqlalchemy.exc import OperationalError

from app.common.config.logging.logger import log

T = TypeVar("T")

# 第 n 次失败后等待的秒数；用完即放弃。
_BACKOFF_SECONDS = (0.5, 1.0, 2.0)


def retry_when_locked(write: Callable[[], T], *, what: str, data: dict[str, object]) -> T:
    """执行 ``write``，锁冲突时退避重试；重试用完或遇到其他错误时原样抛出。每次重试记一条告警，``what`` 说明
    是哪种写入。"""
    for delay in _BACKOFF_SECONDS:
        try:
            return write()
        except OperationalError as exc:
            if not _is_lock_conflict(exc):
                raise
            log.warning(
                "storage_write_retry",
                extra={
                    "msg": "主库被占用，稍后重试写入",
                    "data": {**data, "what": what, "retry_in": delay},
                },
            )
        time.sleep(delay)
    return write()


def _is_lock_conflict(exc: OperationalError) -> bool:
    original = exc.orig
    return isinstance(original, sqlite3.OperationalError) and (
        "locked" in str(original) or "busy" in str(original)
    )
