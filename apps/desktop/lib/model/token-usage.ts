/**
 * 归一的模型 token 用量：Run 用量（对话 snapshot 的 `activity.usage` / `outcome.usage`、观测页的运行节点）
 * 与观测页的行级用量是同一个形状，各协议的原始用量由后端换算。
 *
 * `input_tokens` 是输入总量，含读缓存与写缓存的部分；`cache_hit_tokens`、`cache_write_tokens` 是它的子集，
 * `cache_miss_tokens` = 输入 − 命中。厂商没给明细的字段为 null。
 */
export type TokenUsage = {
  input_tokens: number | null;
  output_tokens: number | null;
  total_tokens: number | null;
  cache_hit_tokens: number | null;
  cache_write_tokens: number | null;
  cache_miss_tokens: number | null;
  reasoning_tokens: number | null;
};

/**
 * 缓存命中率（百分数，保留一位小数）：命中 ÷ 输入总量。全仓只此一种算法，用量弹层与观测页共用。
 * 没有用量、命中或输入缺明细、输入为 0 时没有命中率（null），不当作 0%。
 */
export function cacheHitRate(usage: Pick<TokenUsage, "input_tokens" | "cache_hit_tokens"> | null | undefined): number | null {
  const input = usage?.input_tokens ?? null;
  const hit = usage?.cache_hit_tokens ?? null;
  if (input === null || hit === null || input === 0) return null;
  return Math.round((hit / input) * 1000) / 10;
}
