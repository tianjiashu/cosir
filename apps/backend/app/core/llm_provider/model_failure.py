"""读取模型异常里厂商的原话：从 SDK 异常保留的 HTTP 响应体中提取 ``message``；请求根本没发到厂商（本机网络或
代理不通）时，以网络失败的具体说法代替（``NetworkFailure``）。

两种协议的 SDK 异常都把解析后的响应体放在 ``body`` 数据属性上，所以这里不分协议。把异常归到哪个
错误种类不在这里：见各协议的 ``ChatModel.classify_failure`` 与 ``model_factory.classify_model_failure``。

本模块不负责日志、用户文案、Run 状态迁移或重试策略。提取失败时返回 ``None``，不影响 workflow
将 Run 收敛为失败状态。
"""

from __future__ import annotations

import json
from collections import deque
from collections.abc import Iterator, Mapping
from typing import Any

from app.utils.network_failure import NetworkFailure


def exception_chain(exc: BaseException) -> Iterator[BaseException]:
    """按当前异常到最内层 cause 的顺序遍历异常链，并避免循环引用。"""

    seen: set[int] = set()
    current: BaseException | None = exc
    while current is not None and id(current) not in seen:
        seen.add(id(current))
        yield current
        current = current.__cause__ or current.__context__


def _as_mapping(value: Any) -> Mapping[str, Any] | None:
    """将响应体或错误节点解析为映射；JSON 字符串只在可解析为对象时接受。"""

    if isinstance(value, Mapping):
        return value
    if isinstance(value, str):
        try:
            decoded = json.loads(value)
        except (TypeError, ValueError):
            return None
        if isinstance(decoded, Mapping):
            return decoded
    return None


def _error_nodes(body: Any) -> Iterator[Mapping[str, Any]]:
    """按错误对象优先的顺序遍历常见的响应包装结构（两种协议的错误体都是 ``{"error": {"message": ...}}``）。"""

    root = _as_mapping(body)
    if root is None:
        return

    pending: deque[Mapping[str, Any]] = deque([root])
    seen: set[int] = set()
    while pending:
        node = pending.popleft()
        if id(node) in seen:
            continue
        seen.add(id(node))
        yield node

        # 优先读取明确的 error/detail，再兼容部分端点的 data/result 外层包装。
        for key in ("error", "detail", "data", "result"):
            nested = _as_mapping(node.get(key))
            if nested is not None:
                pending.append(nested)


def _response_body(exc: BaseException) -> Any | None:
    """读取第三方异常的响应体数据属性；不读取状态码或调用异常对象的方法。"""

    # 两种协议的 SDK 异常都在 body 数据属性中保留解析后的 HTTP 响应体。
    # 这是第三方对象的数据属性读取；异常对象不满足该形状时按无响应体处理。
    try:
        return getattr(exc, "body", None)
    except Exception:
        return None


def extract_model_response_message(exc: BaseException) -> str | None:
    """从模型异常的 HTTP 响应体提取原始 message 字段；没有响应（本机网络或代理不通）时给出网络失败的具体说法。

    Run 失败、连接测试与模型发现都把它附在受控文案之后：受控文案只说「请检查网络或代理设置」，这里补上到底是
    代理连不出去、域名解析不了还是超时（``NetworkFailure``），用户不用再翻日志。

    参数:
        exc: 模型调用链路上抛出的异常；可能是 SDK 包装后的异常。

    返回:
        响应体中首个非空 ``message`` / ``msg`` 字符串，保留其原始内容，仅去除首尾空白；没有响应体但认得出
        网络失败时返回它给用户的说法；都没有时返回 ``None``。

    异常:
        无。响应体属性读取、JSON 解析或异常链不可用时返回 ``None``，不影响失败收尾。

    副作用:
        无。只读取异常数据属性并解析已存在的响应体，不访问网络、数据库或写日志。
    """

    for current in exception_chain(exc):
        body = _response_body(current)
        for node in _error_nodes(body):
            for field in ("message", "msg"):
                message = node.get(field)
                if isinstance(message, str) and message.strip():
                    return message.strip()
    network = NetworkFailure.from_exception(exc)
    return network.for_user() if network is not None else None


__all__ = ["exception_chain", "extract_model_response_message"]
