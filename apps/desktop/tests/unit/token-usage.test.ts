import { describe, expect, it } from "vitest";

import { cacheHitRate } from "@/lib/model/token-usage";

describe("cacheHitRate：命中 ÷ 输入总量，用量弹层与观测页共用", () => {
  it("按输入总量算，保留一位小数", () => {
    expect(cacheHitRate({ input_tokens: 1_434_097, cache_hit_tokens: 1_423_872 })).toBe(99.3);
    expect(cacheHitRate({ input_tokens: 2_000, cache_hit_tokens: 1_500 })).toBe(75);
    expect(cacheHitRate({ input_tokens: 1_000, cache_hit_tokens: 0 })).toBe(0);
  });

  it("没有用量、命中或输入缺明细、输入为 0 时没有命中率，不当作 0%", () => {
    expect(cacheHitRate(null)).toBeNull();
    expect(cacheHitRate(undefined)).toBeNull();
    expect(cacheHitRate({ input_tokens: 1_000, cache_hit_tokens: null })).toBeNull();
    expect(cacheHitRate({ input_tokens: null, cache_hit_tokens: 100 })).toBeNull();
    expect(cacheHitRate({ input_tokens: 0, cache_hit_tokens: 0 })).toBeNull();
  });
});
