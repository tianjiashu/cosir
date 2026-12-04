import { describe, expect, it } from "vitest";

import { BrowserTabFollow } from "@/lib/browser/browser-tab-follow";

function tab(tabId: string, openerId: string | null = null) {
  return { tabId, openerId };
}

describe("BrowserTabFollow.of", () => {
  it("正被看着的网页开出新标签时跟过去，同一次出现多个时取最后一个", () => {
    const before = [tab("t1"), tab("t2")];
    expect(BrowserTabFollow.of("t1", before, [...before, tab("t3", "t1")])?.tabId).toBe("t3");
    expect(BrowserTabFollow.of("t1", before, [...before, tab("t3", "t1"), tab("t4", "t1")])?.tabId).toBe("t4");
  });

  // 潜在缺陷：Agent 在后台网页上点出的弹窗抢走用户正在看的内容。
  it("只跟正被看着的网页：别的网页开出的弹窗不跟", () => {
    const before = [tab("t1"), tab("t2")];
    expect(BrowserTabFollow.of("t1", before, [...before, tab("t3", "t2")])).toBeNull();
  });

  // 潜在缺陷：用户手动切回来源网页后，已存在的弹窗每次推送都把它拽走。
  it("只在新标签出现那一刻跟随：弹窗早就在时不再拽走", () => {
    const tabs = [tab("t1"), tab("t3", "t1")];
    expect(BrowserTabFollow.of("t1", tabs, tabs.map((item) => ({ ...item })))).toBeNull();
  });

  it("正被看着的网页关闭：来源还在回到来源，来源不在交给调用方按位置回落", () => {
    const tabs = [tab("t1"), tab("t2"), tab("t3", "t1")];
    expect(BrowserTabFollow.of("t3", tabs, [tab("t1"), tab("t2")])?.tabId).toBe("t1");
    const closed = BrowserTabFollow.of("t3", tabs.slice(1), [tab("t2")]);
    expect(closed).not.toBeNull();
    expect(closed?.tabId).toBeNull();
    expect(BrowserTabFollow.of("t2", tabs, [tab("t1"), tab("t3", "t1")])?.tabId).toBeNull();
  });

  it("关闭的不是正被看着的网页时不改", () => {
    const tabs = [tab("t1"), tab("t2", "t1")];
    expect(BrowserTabFollow.of("t1", tabs, [tab("t1")])).toBeNull();
  });

  // 潜在缺陷：显式激活先于镜像收到新标签时，同一次推送里的弹窗或关闭规则覆盖掉这次选择。
  it("刚显式激活、镜像这一刻才收到的网页不套规则", () => {
    const before = [tab("t1")];
    expect(BrowserTabFollow.of("t5", before, [tab("t1"), tab("t2", "t5"), tab("t5")])).toBeNull();
    expect(BrowserTabFollow.of("t5", before, [tab("t1")])).toBeNull();
  });
});
