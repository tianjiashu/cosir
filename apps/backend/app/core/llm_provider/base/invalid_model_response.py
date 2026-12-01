"""端点答了但不是可用模型响应时抛出的异常。"""


class InvalidModelResponse(Exception):
    """端点答了，但不是可用的模型响应（返回了网页、结构不对的 JSON，或流里什么都没有）。

    SDK 对这类应答并不总是抛自己的异常（非 JSON 的应答会被原样当成字符串返回），所以由协议实现在
    读取处显式抛出；归类见 ``model_factory.classify_model_failure``。
    """
