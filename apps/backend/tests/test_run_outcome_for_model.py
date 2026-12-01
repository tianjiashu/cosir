"""Run 结束原因给模型的说法：不交出原始 code、不交出给用户的中文操作指引，配置类错误说明重试无用。"""

from __future__ import annotations

from app.core.workflow.run_outcome_for_model import describe_run_end


def test_config_failures_say_retrying_will_not_help() -> None:
    for code in ("model_auth_failed", "model_insufficient_quota", "model_resolve_failed"):
        assert "retrying will not help until the user fixes them" in describe_run_end(code)


def test_transient_failures_say_a_retry_may_work() -> None:
    assert describe_run_end("model_rate_limited").endswith("a retry may work")


def test_unknown_codes_never_leak_the_raw_code() -> None:
    assert describe_run_end("some_new_code") == "failed: an internal error stopped it"
    assert describe_run_end(None) == "failed: an internal error stopped it"
