"""指令来源的预算诊断：超出配置写入预算时告警，运行时仍保留完整规则。"""

from app.common.config.logging.logger import log
from app.common.token_estimator import TokenEstimator


def warn_instruction_budget(content: str, *, source: str, max_tokens: int) -> None:
    """在来源缓存加载时检查一次；不截断、不摘要，不把诊断变成另一份指令。"""
    tokens = TokenEstimator.estimate(content)
    if tokens > max_tokens:
        log.warning(
            "system_prompt_instruction_over_budget",
            extra={
                "msg": "指令超出配置写入预算，运行时保留完整原文",
                "data": {"source": source, "estimated_tokens": tokens, "max_tokens": max_tokens},
            },
        )
