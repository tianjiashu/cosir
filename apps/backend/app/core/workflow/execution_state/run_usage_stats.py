"""Run 的模型用量快照；Run 终态、等待或结构化支线收束时写回业务记录。"""

from dataclasses import asdict, dataclass

from app.core.llm_provider.base.model_usage import ModelUsage


@dataclass
class RunUsageStats:
    """Run 级 token 用量：最近一次模型请求的用量（覆盖更新，不累加）。

    各字段语义见 ``ModelUsage``。每次请求的用量已是该次请求的全量（输入含整段历史），逐次相加会把
    历史重复计入；所以 Run 的用量取最后一次请求的快照，上下文占用也按它算。
    """

    input_tokens: int | None = None
    output_tokens: int | None = None
    total_tokens: int | None = None
    cache_hit_tokens: int | None = None
    cache_write_tokens: int | None = None
    cache_miss_tokens: int | None = None
    reasoning_tokens: int | None = None

    def add(self, usage: ModelUsage | None) -> None:
        """用一次模型请求的用量覆盖当前快照；厂商没给用量时保持原值。

        输入量例外：厂商给了零或没给时不覆盖已有的正值（个别厂商在流的最后一片把输入记成零）。
        """
        if usage is None:
            return
        previous_input = self.input_tokens
        for name, value in usage.model_dump().items():
            setattr(self, name, value)
        if not usage.input_tokens and previous_input:
            self.input_tokens = previous_input

    def to_dict(self) -> dict[str, int | None] | None:
        """可序列化字典；所有值均未知时返回 ``None``，避免把缺少用量伪装成零用量。"""
        values = asdict(self)
        return values if any(value is not None for value in values.values()) else None
