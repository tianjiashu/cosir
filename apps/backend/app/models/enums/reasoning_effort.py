"""推理强度的取值集合与档位规则：Run 的选择、Agent 偏好声明与模型请求共用这一份。"""

from collections.abc import Sequence
from typing import Literal, get_args

ReasoningEffort = Literal["low", "medium", "high", "xhigh", "max"]

# 由弱到强的次序；「最接近的一档」按它算距离。
REASONING_EFFORTS: tuple[ReasoningEffort, ...] = get_args(ReasoningEffort)


def closest_effort(
    levels: Sequence[ReasoningEffort], preferred: ReasoningEffort | None
) -> ReasoningEffort | None:
    """把想要的强度收敛到模型真有的档位：有就用它，没有取最接近的一档，距离相同取较低的。

    模型没有档位或没有偏好时返回 ``None``（请求里不带强度，由厂商取默认）。偏好来自 Agent 配置或
    派生时带过来的发起配置，写它的人不知道最终落到哪个模型上，所以这里收敛而不是报错；用户在输入框里
    亲手选的强度由发送边界（``ModelConfigService.check_launch_config``）按档位拒绝，不走到这里。
    """
    if preferred is None or not levels:
        return None
    if preferred in levels:
        return preferred
    wanted = REASONING_EFFORTS.index(preferred)
    return min(levels, key=lambda level: (abs(REASONING_EFFORTS.index(level) - wanted), REASONING_EFFORTS.index(level)))
