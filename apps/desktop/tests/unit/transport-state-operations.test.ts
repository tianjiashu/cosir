import { describe, expect, it } from "vitest";

import {
  isActivityActive,
  readRuntimeTransportState,
  transportMessageCount,
} from "@/lib/assistant/transport/transport-state-operations";
import { activity, assistantMessage, queuedMessage, transportState, userMessage } from "./transport-fixtures";

describe("transport state operations", () => {
  it("counts canonical messages without queued inputs", () => {
    const snapshot = transportState({
      messages: [userMessage("1", 1), assistantMessage("assistant-1", 1)],
      queuedMessages: [queuedMessage("2")],
    });
    expect(transportMessageCount(snapshot)).toBe(2);
  });

  it.each([
    [null, false],
    ["running", true],
    ["suspended", true],
    ["completed", false],
    ["failed", false],
    ["cancelled", false],
  ] as const)("活动 %s → 活动态 %s", (status, expected) => {
    const snapshot = transportState({ activity: status === null ? null : activity(1, status) });
    expect(isActivityActive(snapshot)).toBe(expected);
  });
});

describe("runtime transport state 读取契约", () => {
  // 目的：不可信的 thread external state（未提交 / 无 state 的作用域）必须收敛为「未就绪」
  // 语义，而不是在组件里被断言成契约类型后在渲染期抛错。潜在缺陷：整屏渲染失败。
  it("把未就绪的 external state 收敛为 null 而非抛错", () => {
    const snapshot = transportState({ activity: activity(1, "running") });
    expect(readRuntimeTransportState(null)).toBeNull();
    expect(readRuntimeTransportState(undefined)).toBeNull();
    expect(readRuntimeTransportState({})).toBeNull();
    expect(readRuntimeTransportState({ runs: [], current_run_id: null })).toBeNull();
    expect(readRuntimeTransportState(snapshot)).toBe(snapshot);
  });
});
