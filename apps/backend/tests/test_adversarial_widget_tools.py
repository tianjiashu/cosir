"""对抗用例：卡片工具放进真实会话（撤回、分叉、同批多次调用、看不了图的模型、子 Agent）之后还守不守规则。"""

from __future__ import annotations

from concurrent.futures import Future
from typing import Any

import pytest

from app.assistant_transport.service.assistant_transport_service import AssistantTransportService
from app.common.config.constant import Constant
from app.core.tool.multi_agent.session_tool_scope import main_agent_tool_surface
from app.models.session.session_kind import SessionType
from app.service import depends
from tests.test_adversarial_reply_composition import (
    Env,
    edit,
    outline,
    says,
    send_and_settle,
    show,
)


def _tool_results(env: Env) -> list[str]:
    """最后一次请求里模型看到的工具结果。"""
    return [m["content"] for m in env.model.requests[-1] if m["role"] == "tool"]


def _images(env: Env) -> int:
    return str(env.model.requests[-1]).count("data:image/")


async def test_an_edit_starts_from_the_version_this_conversation_still_shows(
    backend_env, tmp_path, monkeypatch
) -> None:
    """撤回的修改不再是底稿；分叉接着改自己继承到的那一版，来源之后的修改与它无关。"""
    steps = [
        says("", show("<p>红</p>", "c1")), says("完"),
        says("", edit("红", "绿", "c2")), says("完"),
        says("", edit("红", "蓝", "c3")), says("完"),
        says("", edit("红", "黄", "c4")), says("完"),
    ]
    env = Env(tmp_path, monkeypatch, steps)
    try:
        await send_and_settle(env, "画")
        await send_and_settle(env, "改绿")
        latest = [m for m in env.live()["messages"] if m["role"] == "user"][-1]
        await AssistantTransportService().withdraw(env.session.id, int(latest["id"].rsplit("-", 1)[-1]))
        env.check()
        await send_and_settle(env, "改蓝")
        env.check()

        fork = await depends.get_session_service().fork_session(env.session.id, turn=1)
        await send_and_settle(env, "分叉里改黄", fork.id)
        assert env.host.rendered == ["<p>红</p>", "<p>绿</p>", "<p>蓝</p>", "<p>黄</p>"]
        # 更早回复里的卡片不动，新版本出现在各自的新回复里；继承来的历史全部话可见、卡片照样在。
        inherited, edited = env.replies(fork.id)
        assert outline(inherited) == [("body", "widget", "<p>红</p>"), ("body", "text", "完")]
        assert outline(edited) == [("body", "widget", "<p>黄</p>"), ("body", "text", "完")]
    finally:
        await env.close()


async def test_edits_in_one_response_build_on_each_other(backend_env, tmp_path, monkeypatch) -> None:
    """同一条回复里连续改：每次接着上一次（没画出来的也算），第三次失败劝停，画出来后重新计数。"""
    calls = [
        show("<p>BAD</p>", "c1"),
        edit("BAD", "BAD2", "c2", index=1),
        edit("BAD2", "BAD3", "c3", index=2),
        edit("BAD3", "好", "c4", index=3),
        edit("好", "BAD4", "c5", index=4),
    ]
    env = Env(tmp_path, monkeypatch, [says("画", *calls), says("完")])
    try:
        await send_and_settle(env, "画")
        env.check()
        assert env.host.rendered == ["<p>BAD</p>", "<p>BAD2</p>", "<p>BAD3</p>", "<p>好</p>", "<p>BAD4</p>"]
        assert ["Explain it in text instead" in result for result in _tool_results(env)] == [
            False, False, True, False, False,
        ]
        # 最后一次改坏了，用户看到的仍是画得出来的那一版。
        assert ("body", "widget", "<p>好</p>") in outline(env.replies()[0])
    finally:
        await env.close()


@pytest.mark.parametrize("vision", [True, False])
async def test_failure_screenshots_share_the_image_rules(backend_env, tmp_path, monkeypatch, vision) -> None:
    """失败的截图也占整批图片上限；看不了图的模型一张都不收到，但失败原因不能跟着丢。"""
    limit = Constant.Attachment.MAX_IMAGES_PER_INPUT
    calls = [show(f"<p>BAD{i}</p>", f"c{i}", f"图{i}", i) for i in range(limit + 2)]
    env = Env(tmp_path, monkeypatch, [says("", *calls), says("完")], vision=vision)
    try:
        await send_and_settle(env, "画")
        env.check()
        assert _images(env) == (limit if vision else 0)
        results = _tool_results(env)
        assert all("boom" in result for result in results)
        assert ["not shown" in result for result in results] == [not vision] * limit + [True, True]
    finally:
        await env.close()


async def test_a_child_agent_that_copied_the_schema_still_cannot_draw(backend_env, tmp_path, monkeypatch) -> None:
    """带上下文的委派原样沿用来源的工具面，靠运行期准入挡住：不发给宿主，结果里也没有卡片。"""
    steps = [says("", show("<p>1</p>", "c1"), edit("1", "2", "c2", index=1)), says("完")]
    env = Env(tmp_path, monkeypatch, steps)
    try:
        child = depends.get_session_service().create_session(
            env.workspace.id, "child", session_type=SessionType.DELEGATED, deriver_session_id=env.session.id,
            tool_surface=main_agent_tool_surface(), derivation_depth=1,
        )
        await send_and_settle(env, "画", child.id)
        assert env.host.rendered == []
        assert all("not allowed" in result for result in _tool_results(env))
    finally:
        await env.close()


async def test_widget_code_survives_storage_unchanged(backend_env, tmp_path, monkeypatch) -> None:
    """代码按原样存取：引号、转义、行分隔符、表情与首尾空白差一个字符，下一次精确替换就对不上。"""
    code = (
        "\n<style>p::after{content:'\\201C \\\\'}</style>\r\n<p>" + chr(0x2028)
        + """😀 &amp; "x"</p><script>'<\\/script>'</script>\t """
    )
    steps = [says("", show(code, "c1")), says("完"), says("", edit("😀", "🙂", "c2")), says("完")]
    env = Env(tmp_path, monkeypatch, steps)
    try:
        await send_and_settle(env, "画")
        env.check()
        await send_and_settle(env, "改")
        env.check()
        assert env.host.rendered == [code, code.replace("😀", "🙂")]
    finally:
        await env.close()


async def test_a_widget_that_crashes_the_renderer_is_the_one_being_fixed(
    backend_env, tmp_path, monkeypatch
) -> None:
    """耗尽内存的脚本会让试渲染页面崩溃，与「停不下来」一样是卡片自己的问题：要留底，接着改的是它而不是更早那版。"""
    steps = [
        says("", show("<p>旧版 标题</p>", "c1")),
        says("", show("<p>CRASH 新版 标题</p>", "c2")),
        says("", edit("标题", "新标题", "c3")),
        says("完"),
    ]
    env = Env(tmp_path, monkeypatch, steps)
    render = env.host.submit_tool

    def crash(name: str, params: dict[str, Any], meta: dict[str, Any]) -> Future[Any]:
        future = render(name, params, meta)
        if "新版 标题" not in params["arguments"]["widget_code"]:
            return future
        crashed: Future[Any] = Future()
        # 宿主把页面崩溃当成卡片自己的错误交回（electron/main/widgets/widget-check.ts）。
        crashed.set_result(
            {
                "ok": False,
                "blank": False,
                "errors": [{"kind": "crash", "message": "the widget crashed (oom)", "line": None}],
                "width": 720,
                "height": 0,
                "image": None,
            }
        )
        return crashed

    monkeypatch.setattr(env.host, "submit_tool", crash)
    try:
        await send_and_settle(env, "画")
        env.check()
        assert env.host.rendered[-1] == "<p>CRASH 新版 新标题</p>"
    finally:
        await env.close()
