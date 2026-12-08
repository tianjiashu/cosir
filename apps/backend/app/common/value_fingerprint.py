"""结构化值指纹：判断两个可 JSON 化的值是否相同，与对象键的顺序无关。

服务配置有没有变（MCP 测试记录、连接池）、提议之后目标状态有没有变、工具定义有没有变、隐藏路径设置有没有变、
两个提议是不是改同一个目标，问的都是「这个值变没变」，共用这一条规范化规则，不在各处手写 ``json.dumps`` 加哈希。

规范形式：``json.dumps(ensure_ascii=False, sort_keys=True, separators=(",", ":"))`` 的 UTF-8 字节，取完整 SHA-256。
对象键排序，所以键顺序不算变化；列表保持顺序，元素顺序变了算变化（顺序有意义的值要按原序比较，顺序无意义
的由调用方先排好）。哪些部分参与比较由拥有事实的一方先裁剪（去掉启停开关、密钥原文等），这里只规范化与哈希。

**算法不得改动**：结果已持久化——MCP 定义指纹在 ``mcp_machine_state.json`` 的测试记录里，提议的
``before_fingerprint`` 在数据库里。改了参数或哈希，已测试的 MCP 服务会全部变回「未测试」、已有提议会被判过期。
``tests/test_value_fingerprint.py`` 用固定已知值钉住。

不归这里：文本内容是否等价（忽略空白排版）用 ``common/text_fingerprint.py``；文件字节有没有被写过用
``service/configuration/file_store.py`` 的 revision。
"""

from __future__ import annotations

import hashlib
import json

from pydantic import JsonValue


def value_fingerprint(value: JsonValue) -> str:
    """``value`` 规范形式的 SHA-256 十六进制全文；``None`` 也有固定指纹（「本来没有」同样可比）。

    异常:
        TypeError: ``value`` 含无法 JSON 序列化的对象（调用方应先 ``model_dump(mode="json")``）。
    """

    canonical = json.dumps(value, ensure_ascii=False, sort_keys=True, separators=(",", ":"))
    return hashlib.sha256(canonical.encode("utf-8")).hexdigest()
