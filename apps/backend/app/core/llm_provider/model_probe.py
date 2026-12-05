"""模型连接真实探活：复用运行期模型构建入口做一次最小流式调用。

给定一份已解析的 ``ResolvedModel``，用运行期同一构建入口（``build_chat_model``）发起一次最小流式
请求，判定该配置能否产出生成内容；失败归到与 Run 失败同一套模型错误种类（``ErrorKind``），并带上
厂商的原话。面向用户的文案由 service 层的文案目录映射，这里不管。

为什么必须复用 ``build_chat_model``：连接测试与运行期一旦各写一套请求实现，URL 拼接、流式参数与
成功判据就会分叉。历史事故即为实例——「非流式 + 只看 HTTP 状态码」把返回网站首页（200 + HTML）的
错误端点判为连接成功，而运行期因为流里没有任何内容直接判失败。

有意保留的差异：不带工具与多轮上下文；输出上限压到最小，读到第一帧即结束；不带推理强度。

本模块不向调用方抛业务异常——构建期与请求期的失败都归一为 :class:`ModelProbeOutcome`；仅
``asyncio.CancelledError`` 按原语义向上传播。
"""

from __future__ import annotations

import asyncio
from dataclasses import dataclass, replace
from time import perf_counter

from openai.types.chat import ChatCompletionUserMessageParam

from app.common.config.constant import Constant
from app.common.config.logging.logger import log
from app.core.agents.resolved_model import ResolvedModel
from app.core.llm_provider.model_factory import build_chat_model, classify_model_failure
from app.core.llm_provider.model_failure import extract_model_response_message
from app.core.tool.schemas.request_tools import RequestTools
from app.models.enums.error_kind import ErrorKind

__all__ = ["ModelProbeOutcome", "probe_chat_model"]

# 探活只要一帧：输出上限取各协议都接受的最小值附近，控制耗时与成本。
_PROBE_MAX_TOKENS = 16


@dataclass(frozen=True)
class ModelProbeOutcome:
    """一次探活的结果。

    属性:
        ok: 是否读到过至少一帧。
        elapsed_ms: 从进入探活到得出结论的毫秒数。
        failure_kind: 失败时的模型错误种类；``ok`` 为 True 时为 None。
        vendor_message: 厂商响应体里的原话（没有响应体时为 None）；只给配置页显示。
        detail: 供日志使用的简短原因（异常类型名），不含 Key 与响应正文。
    """

    ok: bool
    elapsed_ms: int
    failure_kind: ErrorKind | None = None
    vendor_message: str | None = None
    detail: str = ""


async def probe_chat_model(
    model_settings: ResolvedModel,
    *,
    timeout_seconds: float = Constant.LLM.REQUEST_TIMEOUT_SECONDS,
) -> ModelProbeOutcome:
    """用运行期构建入口对一份模型配置做一次真实流式探活。

    参数:
        model_settings: 已解析的模型（``resolve_model`` 的产物）。
        timeout_seconds: 请求阶段的超时上限；模型构建是本地同步构造，不受它约束。

    副作用:
        发起一次真实模型请求（极小量 token）；失败时写一条 ``model_probe_failed`` warning 日志
        （不含 Key），流关闭失败时另写 ``model_probe_stream_close_failed``（不改变已得出的结论）。
    """

    started = perf_counter()
    settings = replace(model_settings, max_tokens=_PROBE_MAX_TOKENS, reasoning_effort=None)

    try:
        model = build_chat_model(settings)
        async with asyncio.timeout(timeout_seconds):
            stream = model.stream(
                [ChatCompletionUserMessageParam(content="ping", role="user")],
                tools=RequestTools(schemas=(), admitted=frozenset()),
            )
            try:
                async for _frame in stream:
                    # 第一帧即证明端点、模型与流式通道可用；不等待整段生成。
                    return ModelProbeOutcome(ok=True, elapsed_ms=_elapsed_ms(started))
            finally:
                # 提前返回时必须显式关闭流，避免连接与异步生成器悬挂；关闭本身失败不得改变
                # 已得出的结论（成功不能被降级为失败），因此单独兜住并只记日志。
                try:
                    try:
                        await stream.aclose()
                    finally:
                        await model.close()
                except Exception as exc:  # noqa: BLE001 —— 已记 warning 与堆栈；关闭失败不改结论
                    log.warning(
                        "model_probe_stream_close_failed",
                        exc_info=True,
                        extra={
                            "msg": "探活流关闭失败",
                            "data": {
                                "model": settings.model_name,
                                "base_url": settings.base_url,
                                "detail": type(exc).__name__,
                            },
                        },
                    )
    except TimeoutError:
        return _failure(started, model_settings, ErrorKind.MODEL_TIMEOUT, "probe timed out")
    except Exception as exc:  # noqa: BLE001 —— 边界：探活失败归类为结果
        return _failure(
            started,
            model_settings,
            classify_model_failure(exc) or ErrorKind.MODEL_UNKNOWN,
            type(exc).__name__,
            vendor_message=extract_model_response_message(exc),
        )

    # 循环自然结束且没有任何帧：端点有响应但没有可解析的生成内容。
    return _failure(
        started, model_settings, ErrorKind.MODEL_INVALID_RESPONSE, "stream produced no frame"
    )


def _elapsed_ms(started: float) -> int:
    return int((perf_counter() - started) * 1000)


def _failure(
    started: float,
    model_settings: ResolvedModel,
    kind: ErrorKind,
    detail: str,
    *,
    vendor_message: str | None = None,
) -> ModelProbeOutcome:
    """记录失败日志并构造失败结果（不含 Key）。"""

    elapsed_ms = _elapsed_ms(started)
    log.warning(
        "model_probe_failed",
        extra={
            "msg": "模型探活失败",
            "data": {
                "model": model_settings.model_name,
                "base_url": model_settings.base_url,
                "failure_kind": kind.value,
                "detail": detail,
                "vendor_message": vendor_message,
                "elapsed_ms": elapsed_ms,
            },
        },
    )
    return ModelProbeOutcome(
        ok=False,
        elapsed_ms=elapsed_ms,
        failure_kind=kind,
        vendor_message=vendor_message,
        detail=detail,
    )
