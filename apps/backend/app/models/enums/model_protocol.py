"""模型连接的接口协议：连接的事实，建好后不可改（换协议等于换一个连接）。"""

from typing import Literal

ModelProtocol = Literal["openai", "anthropic"]
