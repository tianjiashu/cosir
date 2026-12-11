import type { TransportContextUsage } from "@/lib/assistant/contract";

/** `critical` 起要主动提醒：后端还不会压缩上下文，装不下时运行会失败。 */
export type OccupancyLevel = "normal" | "warning" | "critical";

export type ContextOccupancy = {
  /** 已用 token：最近一步的输入加输出。 */
  used: number;
  /** 窗口上限；响应行没记下时为 null，这时没有百分比与剩余，也不判断高低。 */
  total: number | null;
  /** 已用 ÷ 上限，可以大于 1。 */
  ratio: number | null;
  level: OccupancyLevel;
};

const WARNING_RATIO = 0.65;
const CRITICAL_RATIO = 0.85;

/**
 * 上下文占用的唯一算法：最近一步的输入 + 输出 ÷ 那一步的窗口。
 *
 * 要加上输出：这一步的输出会留在上下文里、成为下一步输入的一部分，只算输入会漏掉最后一步。不用厂商给的总量：
 * 它可能与两项之和对不上。
 */
export function contextOccupancy({ usage, windowTotal }: TransportContextUsage): ContextOccupancy {
  const used = (usage.input_tokens ?? 0) + (usage.output_tokens ?? 0);
  const ratio = windowTotal === null ? null : used / windowTotal;
  const level = ratio === null || ratio < WARNING_RATIO ? "normal" : ratio <= CRITICAL_RATIO ? "warning" : "critical";
  return { used, total: windowTotal, ratio, level };
}

/** 占用百分比的文字：不到 1% 写「<1%」，不写成 0%。 */
export function formatOccupancy(ratio: number): string {
  const percent = Math.round(ratio * 100);
  return `${ratio > 0 && percent === 0 ? "<1" : percent}%`;
}
