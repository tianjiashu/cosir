"""后端固定 JSONL 文件日志的最小行为契约。"""

import json
import logging
from datetime import date
from pathlib import Path

from app.common.config.logging.configuration import configure_logging, shutdown_logging
from app.common.config.logging.context.log_context_store import merge_log_context, reset_log_context
from app.common.config.logging.logger import log


def test_configure_logging_writes_fixed_jsonl_record(tmp_path: Path) -> None:
    """日志只落本地文件，并输出固定顶层字段。"""

    configure_logging(tmp_path)
    token = merge_log_context(trace_id="a" * 32)
    try:
        log.info(
            "backend_file_log_test",
            extra={"msg": "固定格式日志测试", "data": {"session_id": "session-1"}},
        )
    finally:
        reset_log_context(token)
        shutdown_logging()

    log_file = tmp_path / f"backend-{date.today().isoformat()}.log"
    records = [json.loads(line) for line in log_file.read_text(encoding="utf-8").splitlines()]
    record = next(item for item in records if item["event"] == "backend_file_log_test")
    assert set(record) == {
        "ts",
        "level",
        "logger",
        "trace_id",
        "caller",
        "event",
        "msg",
        "data",
        "error",
        "truncated",
    }
    assert record["level"] == "INFO"
    assert record["trace_id"] == "a" * 32
    assert record["msg"] == "固定格式日志测试"
    assert record["data"] == {"session_id": "session-1"}


def test_third_party_records_keep_their_text(tmp_path: Path) -> None:
    """uvicorn 写进同一文件的记录没有事件名与说明：msg 取它的原文，否则落盘后看不出写了什么。"""

    configure_logging(tmp_path)
    try:
        uvicorn_log = logging.getLogger("uvicorn.error")
        uvicorn_log.error("Cancel %s running task(s), timeout graceful shutdown exceeded", 2)
        uvicorn_log.error("Bad %d format", "not-a-number")
    finally:
        shutdown_logging()

    log_file = tmp_path / f"backend-{date.today().isoformat()}.log"
    records = [json.loads(line) for line in log_file.read_text(encoding="utf-8").splitlines()]
    messages = [item["msg"] for item in records if item["logger"] == "uvicorn.error"]
    assert "Cancel 2 running task(s), timeout graceful shutdown exceeded" in messages
    # 参数与模板对不上时不丢记录，退回模板原文。
    assert "Bad %d format" in messages


def test_shutdown_logging_does_not_close_unmanaged_handlers(tmp_path: Path) -> None:
    """测试或调用方临时 handler 不应被日志配置生命周期误关闭。"""

    logger = logging.getLogger("coding_agent.backend")
    unmanaged = logging.NullHandler()
    logger.addHandler(unmanaged)
    configure_logging(tmp_path)
    try:
        assert unmanaged in logger.handlers
    finally:
        logger.removeHandler(unmanaged)
        shutdown_logging()

