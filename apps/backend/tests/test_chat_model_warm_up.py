"""模型 SDK 预热：每种协议的罐装应答都能离线走通真实的请求与解析路径。

罐装应答对不上升级后的 SDK 时生产上只记 warning（首个 Run 回到在事件循环上初始化），这里把它拦在测试里。
"""

from __future__ import annotations

import logging

import pytest

from app.core.llm_provider.model_factory import CHAT_MODELS, warm_up_chat_models


@pytest.mark.parametrize("protocol", sorted(CHAT_MODELS))
async def test_warm_up_runs_offline_through_the_real_paths(protocol: str) -> None:
    await CHAT_MODELS[protocol].warm_up()


def test_warm_up_failure_of_one_protocol_is_logged_and_does_not_stop_the_others(
    monkeypatch: pytest.MonkeyPatch, caplog: pytest.LogCaptureFixture
) -> None:
    warmed: list[str] = []

    async def broken() -> None:
        raise RuntimeError("canned exchange out of date")

    async def fine() -> None:
        warmed.append("anthropic")

    monkeypatch.setattr(CHAT_MODELS["openai"], "warm_up", broken)
    monkeypatch.setattr(CHAT_MODELS["anthropic"], "warm_up", fine)
    with caplog.at_level(logging.WARNING):
        warm_up_chat_models()

    assert warmed == ["anthropic"]
    assert "llm_sdk_warm_up_failed" in caplog.text
