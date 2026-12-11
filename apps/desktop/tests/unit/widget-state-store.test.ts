import { afterEach, describe, expect, it } from "vitest";

import { readWidgetState, saveWidgetState, useWidgetStateStore } from "@/lib/widget/widget-state-store";
import { sessionRemoval } from "@/lib/removal/removal-registry";

afterEach(() => useWidgetStateStore.setState({ sessions: {} }));

// 目的：卡片滚出视口、放大再收起后用户的选择还在；潜在缺陷：改过的卡片拿到旧代码的状态，或别的会话串进来。
describe("widget state", () => {
  it("is kept per rendered version and session", () => {
    expect(readWidgetState(1, "w1")).toBeNull();
    saveWidgetState(1, "w1", { step: 2 });
    saveWidgetState(1, "w2", { step: 5 });
    expect(readWidgetState(1, "w1")).toEqual({ step: 2 });
    expect(readWidgetState(2, "w1")).toBeNull();
  });

  it("is released with its session", () => {
    saveWidgetState(1, "w1", 1);
    saveWidgetState(2, "w1", 2);
    sessionRemoval.removed([1]);
    expect(readWidgetState(1, "w1")).toBeNull();
    expect(readWidgetState(2, "w1")).toBe(2);
  });
});
