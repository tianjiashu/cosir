"""一次模型请求的归一用量：各协议在自己的响应边界把厂商字段映射成这一种形状。"""

from __future__ import annotations

import math
from typing import Any

from pydantic import BaseModel, ConfigDict


class ModelUsage(BaseModel):
    """单次请求的 token 用量；厂商没给的项保持 ``None``，不当成零。

    ``input_tokens`` 是这次请求的输入总量（含读缓存与写缓存的部分）——上下文占用按它算；
    ``cache_hit_tokens`` 与 ``cache_write_tokens`` 是它的子集，``cache_miss_tokens`` 是没读到缓存的那部分
    （写缓存也算没读到）。``reasoning_tokens`` 是 ``output_tokens`` 的子集。
    """

    model_config = ConfigDict(frozen=True, extra="forbid")

    input_tokens: int | None = None
    output_tokens: int | None = None
    total_tokens: int | None = None
    cache_hit_tokens: int | None = None
    cache_write_tokens: int | None = None
    cache_miss_tokens: int | None = None
    reasoning_tokens: int | None = None

    @classmethod
    def of(
        cls,
        *,
        input_tokens: Any,
        output_tokens: Any,
        total_tokens: Any = None,
        cache_hit_tokens: Any = None,
        cache_write_tokens: Any = None,
        reasoning_tokens: Any = None,
    ) -> ModelUsage | None:
        """由厂商原值构造：逐项校验为非负整数，无效的记为没给；一项都没有时返回 ``None``。

        厂商的用量字段不可信（实测有把明细写成字符串、列表的），所以在这里收敛而不是让一次已完成的
        响应因为用量形状不对而失败。``total_tokens`` 没给时由输入加输出补上；未命中只在输入与命中
        都有效时推导，避免拿两次请求的数字相减。
        """
        values = {
            "input_tokens": cls._count(input_tokens),
            "output_tokens": cls._count(output_tokens),
            "total_tokens": cls._count(total_tokens),
            "cache_hit_tokens": cls._count(cache_hit_tokens),
            "cache_write_tokens": cls._count(cache_write_tokens),
            "reasoning_tokens": cls._count(reasoning_tokens),
        }
        if all(value is None for value in values.values()):
            return None
        consumed, produced, hit = (
            values["input_tokens"],
            values["output_tokens"],
            values["cache_hit_tokens"],
        )
        if values["total_tokens"] is None and consumed is not None and produced is not None:
            values["total_tokens"] = consumed + produced
        miss = max(0, consumed - hit) if consumed and hit is not None else None
        return cls(**values, cache_miss_tokens=miss)

    @staticmethod
    def _count(value: Any) -> int | None:
        """非负有限整数原样返回；``bool``、缺失、负值、带小数或非数值一律视为没给。"""
        if isinstance(value, bool) or not isinstance(value, int | float):
            return None
        if not math.isfinite(value) or value < 0 or value != int(value):
            return None
        return int(value)
