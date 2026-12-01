/**
 * 推理强度的词表、展示名与取值规则（单一来源）。
 *
 * 一个模型支持哪几档由后端给出（模型目录的 `effortLevels`，由弱到强、可能为空），界面只读。
 * 选择 store、选择器与 Agent 配置都从这里取词表、标签与「偏好不在档位里时取哪一档」的规则，不各写一份。
 */
export const REASONING_EFFORT_VALUES = ["low", "medium", "high", "xhigh", "max"] as const;

export type ReasoningEffort = (typeof REASONING_EFFORT_VALUES)[number];

export const REASONING_EFFORT_LABELS: Record<ReasoningEffort, string> = {
  low: "低",
  medium: "中",
  high: "高",
  xhigh: "超高",
  max: "最高",
};

/** 没有可沿用的强度时回到的那一档。 */
const DEFAULT_REASONING_EFFORT: ReasoningEffort = "high";

export function isReasoningEffort(value: unknown): value is ReasoningEffort {
  return REASONING_EFFORT_VALUES.includes(value as ReasoningEffort);
}

/** 一组档位的选项（值 + 展示名），顺序即传入顺序。 */
export function reasoningEffortOptions(levels: readonly ReasoningEffort[]): { id: ReasoningEffort; name: string }[] {
  return levels.map((id) => ({ id, name: REASONING_EFFORT_LABELS[id] }));
}

/** `levels` 里离 `target` 最近的一档（按词表次序算距离）；距离相同取较低的一档。`levels` 不能为空。 */
function nearestReasoningEffort(levels: readonly ReasoningEffort[], target: ReasoningEffort): ReasoningEffort {
  const rank = (effort: ReasoningEffort) => REASONING_EFFORT_VALUES.indexOf(effort);
  const distance = (effort: ReasoningEffort) => Math.abs(rank(effort) - rank(target));
  return levels.reduce((best, level) => {
    const gap = distance(level) - distance(best);
    return gap < 0 || (gap === 0 && rank(level) < rank(best)) ? level : best;
  });
}

/**
 * 一个模型此刻用哪一档：原强度仍在它的档位里就沿用，否则回到 `high`，没有 `high` 取离它最近的一档。
 * 模型没有档位可选（`levels` 为空）时为 null，发送时不带强度。
 */
export function settleReasoningEffort(
  levels: readonly ReasoningEffort[],
  preferred: ReasoningEffort | null,
): ReasoningEffort | null {
  if (levels.length === 0) return null;
  if (preferred !== null && levels.includes(preferred)) return preferred;
  return nearestReasoningEffort(levels, DEFAULT_REASONING_EFFORT);
}
