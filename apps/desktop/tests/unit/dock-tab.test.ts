import { describe, expect, it } from "vitest";

import { BackgroundTasksDockTab, BrowserDockTab, DockTab, ProposalReviewDockTab, WorkspaceFilesDockTab } from "@/lib/dock/dock-tab";

describe("DockTab", () => {
  it("fromKey 与 key 往返，还原成对应子类", () => {
    const tabs = [new BrowserDockTab("tab-1"), new WorkspaceFilesDockTab(), new BackgroundTasksDockTab(), new ProposalReviewDockTab("call-1")];
    for (const tab of tabs) {
      const restored = DockTab.fromKey(tab.key);
      expect(restored).toBeInstanceOf(tab.constructor);
      expect(restored).toEqual(tab);
    }
  });

  it("带冒号的 id 原样保留", () => {
    const restored = DockTab.fromKey(ProposalReviewDockTab.keyOf("call:a:b"));
    expect(restored).toMatchObject({ kind: "configuration-proposal", toolCallId: "call:a:b" });
    expect(DockTab.fromKey(BrowserDockTab.keyOf("t:1"))).toMatchObject({ kind: "browser-tab", tabId: "t:1" });
  });

  it("keyOf 与实例 key 一致，isKey 只认浏览器键", () => {
    expect(BrowserDockTab.keyOf("t1")).toBe(new BrowserDockTab("t1").key);
    expect(ProposalReviewDockTab.keyOf("c1")).toBe(new ProposalReviewDockTab("c1").key);
    expect(BrowserDockTab.isKey(BrowserDockTab.keyOf("t1"))).toBe(true);
    expect(BrowserDockTab.isKey(WorkspaceFilesDockTab.KEY)).toBe(false);
  });

  it("不认识的键直接抛错", () => {
    expect(() => DockTab.fromKey("workbench")).toThrow(/unknown dock tab key/);
    expect(() => DockTab.fromKey("")).toThrow();
  });
});
