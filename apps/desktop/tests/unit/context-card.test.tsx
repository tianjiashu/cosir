import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";

// 服务端渲染读 zustand 的初始状态；卡片只经 useSessionContextUsage 读，这里改成直接读当前状态。
vi.mock("@/lib/context-usage/context-usage-store", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/context-usage/context-usage-store")>();
  return { ...actual, useSessionContextUsage: (sessionId: number | null) => (sessionId === null ? null : actual.useContextUsageStore.getState().sessions[sessionId] ?? null) };
});

import { ContextBody, ContextSummary } from "@/components/conversation-aside/context-card";
import type { TransportContextUsage } from "@/lib/assistant/contract";
import { contextOccupancy, formatOccupancy } from "@/lib/context-usage/context-occupancy";
import { useContextUsageStore } from "@/lib/context-usage/context-usage-store";
import { formatTokenCount, type TokenUsage } from "@/lib/model/token-usage";
import { sessionRemoval } from "@/lib/removal/removal-registry";
import { usage } from "./transport-fixtures";

const measured = (overrides: Partial<TokenUsage>, windowTotal: number | null = 1_000): TransportContextUsage => ({ usage: usage(overrides), windowTotal });
const show = (context: TransportContextUsage) => useContextUsageStore.getState().sync(7, context);
const text = (node: React.ReactNode) => renderToStaticMarkup(<>{node}</>).replace(/<[^>]+>/g, "|").replace(/\|+/g, "|");
afterEach(() => useContextUsageStore.setState({ sessions: {} }));

describe("占用算法", () => {
  it("已用 = 输入 + 输出，不用厂商的总量；没给输出时只算输入", () => {
    expect(contextOccupancy(measured({ input_tokens: 300, output_tokens: 100, total_tokens: 9 }))).toEqual({ used: 400, total: 1_000, ratio: 0.4, level: "normal" });
    expect(contextOccupancy(measured({ input_tokens: 300 })).used).toBe(300);
  });

  it.each([[649, "normal"], [650, "warning"], [850, "warning"], [851, "critical"], [1_200, "critical"]])("占用 %s/1000 是 %s", (used, level) => {
    expect(contextOccupancy(measured({ input_tokens: used })).level).toBe(level);
  });

  it("窗口未知时没有占比，也不判断高低", () => {
    expect(contextOccupancy(measured({ input_tokens: 900 }, null))).toEqual({ used: 900, total: null, ratio: null, level: "normal" });
  });

  it("百分比与 token 数的写法", () => {
    expect([0, 0.001, 0.005, 0.4, 1.2].map(formatOccupancy)).toEqual(["0%", "<1%", "1%", "40%", "120%"]);
    expect([0, 364, 12_345, 999_999, 1_234_567, Number.NaN].map(formatTokenCount)).toEqual(["0", "364", "12k", "1M", "1.2M", "—"]);
  });
});

describe("「上下文」卡", () => {
  it("没有用量时写占位，不写 0%；离开会话回到占位，删除后不留桶", () => {
    const placeholder = () => {
      expect(text(<ContextSummary sessionId={7} />)).toBe("—");
      expect(text(<ContextBody sessionId={7} />)).toContain("模型完成一步后显示");
    };
    placeholder();
    show(measured({ input_tokens: 5 }));
    expect(text(<ContextSummary sessionId={7} />)).toContain("1%");
    useContextUsageStore.getState().sync(7, null);
    placeholder();
    sessionRemoval.removed([7]);
    expect(useContextUsageStore.getState().sessions).toEqual({});
    // 会话页随后卸载：置回 null 不新建空键。
    useContextUsageStore.getState().sync(7, null);
    expect(useContextUsageStore.getState().sessions).toEqual({});
  });

  it("折叠时是占比；窗口未知时是已用量", () => {
    show(measured({ input_tokens: 380, output_tokens: 20 }));
    expect(text(<ContextSummary sessionId={7} />)).toContain("40%");
    show(measured({ input_tokens: 141_000, output_tokens: 364 }, null));
    expect(text(<ContextSummary sessionId={7} />)).toBe("141k");
  });

  it("展开：占用、剩余与最近一步的明细；厂商没给的项不列出来", () => {
    show(measured({ input_tokens: 380, output_tokens: 20, cache_hit_tokens: 190, reasoning_tokens: 0 }));
    const body = text(<ContextBody sessionId={7} />);
    expect(body).toContain("已用 40%|400 / 1k|剩余 600");
    expect(body).toContain("剩余 600|输入|380|缓存命中|50.0%|190|输出|20|其中推理|0");
    expect(body).not.toContain("缓存写入");
    expect(body).not.toContain("接近上限");
  });

  it("超出窗口时写超出多少，条不画出界，并说明后果", () => {
    show(measured({ input_tokens: 1_200 }));
    const html = renderToStaticMarkup(<ContextBody sessionId={7} />);
    expect(html).toContain("已用 120%");
    expect(html).toContain("超出 200，接近上限，装不下时运行会失败");
    expect(html).toContain("width:100%");
    expect(html).toContain('aria-valuenow="100"');
  });

  it("窗口未知时只写已用量，没有占用条", () => {
    show(measured({ input_tokens: 500 }, null));
    const html = renderToStaticMarkup(<ContextBody sessionId={7} />);
    expect(text(<ContextBody sessionId={7} />)).toContain("已用 500|输入|500|");
    expect(html).not.toContain("progressbar");
  });
});
