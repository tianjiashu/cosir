import { beforeEach, describe, expect, it } from "vitest";
import { sessionRemoval } from "@/lib/removal/removal-registry";

import { useBoardViewStore } from "@/lib/background-tasks/board-view-store";

const view = (ownerSessionId: number) => useBoardViewStore.getState().bySession[ownerSessionId];
const store = () => useBoardViewStore.getState();

beforeEach(() => useBoardViewStore.setState({ bySession: {} }));

describe("看板视图", () => {
  it("open 给 focus 进详情，给 revealRowKey 回列表并定位，都不给只回列表", () => {
    store().open(7, { focus: { sessionId: 21, title: "调研" } });
    expect(view(7)).toEqual({ focus: { sessionId: 21, title: "调研" }, reveal: null });
    store().open(7, { revealRowKey: "row-1" });
    expect(view(7)).toEqual({ focus: null, reveal: "row-1" });
    store().open(7, {});
    expect(view(7)).toEqual({ focus: null, reveal: null });
  });

  it("按所属会话存放，互不影响", () => {
    store().open(7, { focus: { sessionId: 21, title: "a" } });
    store().open(8, { revealRowKey: "row-2" });
    expect(view(7).focus?.sessionId).toBe(21);
    expect(view(8)).toEqual({ focus: null, reveal: "row-2" });
  });

  it("setFocus 只改 focus，保留未消费的定位", () => {
    store().open(7, { revealRowKey: "row-1" });
    store().setFocus(7, { sessionId: 22, title: "b" });
    expect(view(7)).toEqual({ focus: { sessionId: 22, title: "b" }, reveal: "row-1" });
    store().setFocus(7, null);
    expect(view(7).focus).toBeNull();
  });

  it("consumeReveal 清掉一次性定位，不动 focus", () => {
    store().open(7, { revealRowKey: "row-1" });
    store().setFocus(7, { sessionId: 22, title: "b" });
    store().consumeReveal(7);
    expect(view(7)).toEqual({ focus: { sessionId: 22, title: "b" }, reveal: null });
  });

  it("会话删除后：被删的子会话 focus 回 null，被删所属会话丢掉视图", () => {
    store().open(7, { focus: { sessionId: 21, title: "a" } });
    store().open(8, { focus: { sessionId: 31, title: "b" } });
    store().open(9, { revealRowKey: "row-9" });
    sessionRemoval.removed([21, 9]);
    expect(view(7)).toEqual({ focus: null, reveal: null });
    expect(view(8).focus?.sessionId).toBe(31);
    expect(view(9)).toBeUndefined();
  });
});
