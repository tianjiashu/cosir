import { beforeEach, describe, expect, it, vi } from "vitest";
import { sessionRemoval } from "@/lib/removal/removal-registry";

import type { BrowserTabSummary } from "@/electron/shared/host-contract";

// 停靠区写入前按宿主镜像物化浏览器标签，并订阅镜像变化做弹窗跟随：两者都截住，由用例按宿主推送的样子驱动。
const mirror = vi.hoisted(() => ({
  tabs: [] as BrowserTabSummary[],
  listener: null as null | ((tabs: readonly BrowserTabSummary[], previous: readonly BrowserTabSummary[] | null) => void),
}));
vi.mock("@/lib/browser/host-state-store", () => ({
  displayedBrowserTabIds: (sessionId: number) => mirror.tabs.filter((tab) => tab.displaySessionId === sessionId).map((tab) => tab.tabId),
  onBrowserTabsChange: (listener: NonNullable<typeof mirror.listener>) => {
    mirror.listener = listener;
    return () => {};
  },
  useDisplayedBrowserTabs: () => [],
}));

import { dockViewOf, useDockStore } from "@/lib/dock/dock-store";
import { BackgroundTasksDockTab, BrowserDockTab, ProposalReviewDockTab, WorkspaceFilesDockTab } from "@/lib/dock/dock-tab";

const FILES = WorkspaceFilesDockTab.KEY;
const BOARD = BackgroundTasksDockTab.KEY;
const web = BrowserDockTab.keyOf;

function tab(tabId: string, displaySessionId = 7, openerId: string | null = null): BrowserTabSummary {
  return {
    tabId, sessionId: displaySessionId, displaySessionId, openerId, createdBy: "agent", url: "https://example.com", title: "",
    loading: false, crashed: false, dialog: null, agentBusy: false, operation: null,
  };
}

/** 按宿主推送替换镜像：先改 `displayedBrowserTabIds` 读到的值，再通知订阅者。 */
function push(next: BrowserTabSummary[], previous: BrowserTabSummary[] | null = mirror.tabs) {
  mirror.tabs = next;
  mirror.listener?.(next, previous);
}

const dock = (sessionId: number) => useDockStore.getState().bySession[sessionId];
const store = () => useDockStore.getState();

beforeEach(() => {
  mirror.tabs = [];
  useDockStore.setState({ open: false, maximized: false, bySession: {} });
});

describe("标签组", () => {
  it("按会话分组：一个会话的标签不出现在另一个会话", () => {
    store().show(7, FILES);
    store().show(8, BOARD);
    expect(dock(7)).toEqual({ order: [FILES], active: FILES });
    expect(dock(8)).toEqual({ order: [BOARD], active: BOARD });
  });

  it("show 追加并激活、展开面板；已开的再 show 只激活，不新增", () => {
    store().show(7, FILES);
    store().show(7, BOARD);
    expect(store().open).toBe(true);
    expect(dock(7)).toEqual({ order: [FILES, BOARD], active: BOARD });
    store().show(7, FILES);
    expect(dock(7)).toEqual({ order: [FILES, BOARD], active: FILES });
  });

  it("提议键只按调用 id：同一调用重复打开只有一个标签", () => {
    store().show(7, ProposalReviewDockTab.keyOf("call-1"));
    store().show(7, ProposalReviewDockTab.keyOf("call-1"));
    store().show(7, ProposalReviewDockTab.keyOf("call-2"));
    expect(dock(7).order).toEqual(["configuration-proposal:call-1", "configuration-proposal:call-2"]);
  });

  it("activate 只切换激活项、不改开合", () => {
    store().show(7, FILES);
    store().show(7, BOARD);
    store().collapse();
    store().activate(7, FILES);
    expect(dock(7).active).toBe(FILES);
    expect(store().open).toBe(false);
  });

  it("关闭激活项时激活下一个，没有下一个时激活上一个；关闭非激活项不改激活", () => {
    const proposal = ProposalReviewDockTab.keyOf("call-1");
    store().show(7, FILES);
    store().show(7, BOARD);
    store().show(7, proposal);
    store().activate(7, BOARD);
    store().close(7, BOARD);
    expect(dock(7)).toEqual({ order: [FILES, proposal], active: proposal });
    store().close(7, proposal);
    expect(dock(7)).toEqual({ order: [FILES], active: FILES });
    store().show(7, BOARD);
    store().close(7, FILES);
    expect(dock(7)).toEqual({ order: [BOARD], active: BOARD });
  });

  it("关掉最后一个标签：active 为 null（选择页），面板不收起", () => {
    store().show(7, FILES);
    store().close(7, FILES);
    expect(dock(7)).toEqual({ order: [], active: null });
    expect(store().open).toBe(true);
  });
});

describe("开合与铺满", () => {
  it("toggle 开合，收起时复位铺满", () => {
    store().toggle();
    expect(store().open).toBe(true);
    store().setMaximized(true);
    store().toggle();
    expect(store()).toMatchObject({ open: false, maximized: false });
  });

  it("collapse 收起并复位铺满", () => {
    store().show(7, FILES);
    store().setMaximized(true);
    store().collapse();
    expect(store()).toMatchObject({ open: false, maximized: false });
  });

  it("铺满跨标签切换与 show 保持", () => {
    store().show(7, FILES);
    store().setMaximized(true);
    store().show(7, BOARD);
    store().activate(7, FILES);
    expect(store().maximized).toBe(true);
  });
});

describe("会话删除", () => {
  it("丢掉被删会话的标签组，其余不动", () => {
    store().show(7, FILES);
    store().show(8, BOARD);
    store().show(9, FILES);
    sessionRemoval.removed([7, 9]);
    expect(Object.keys(store().bySession)).toEqual(["8"]);
  });
});

describe("浏览器标签物化", () => {
  it("写入前把镜像里的网页按宿主顺序物化进 order，之后位置稳定", () => {
    mirror.tabs = [tab("t1"), tab("t2"), tab("x", 8)];
    store().show(7, FILES);
    expect(dock(7).order).toEqual([web("t1"), web("t2"), FILES]);
    // 新网页追加在末尾、不激活。
    mirror.tabs = [...mirror.tabs, tab("t3")];
    store().show(7, BOARD);
    expect(dock(7)).toEqual({ order: [web("t1"), web("t2"), FILES, web("t3"), BOARD], active: BOARD });
  });

  it("已关的网页在写入时从 order 略过", () => {
    mirror.tabs = [tab("t1"), tab("t2")];
    store().show(7, FILES);
    mirror.tabs = [tab("t2")];
    store().activate(7, web("t2"));
    expect(dock(7)).toEqual({ order: [web("t2"), FILES], active: web("t2") });
  });

  it("显式打开一个镜像还没收到的网页：先占位并激活", () => {
    store().show(7, web("t9"));
    expect(dock(7)).toEqual({ order: [web("t9")], active: web("t9") });
  });

  it("关闭激活的网页：入口移除，激活相邻", () => {
    mirror.tabs = [tab("t1"), tab("t2")];
    store().show(7, web("t1"));
    store().close(7, web("t1"));
    expect(dock(7).active).toBe(web("t2"));
  });
});

describe("镜像变化时的跟随", () => {
  it("正被看着的网页开出弹窗：跟过去", () => {
    mirror.tabs = [tab("t1")];
    store().show(7, FILES);
    store().show(7, web("t1"));
    push([tab("t1"), tab("t2", 7, "t1")]);
    expect(dock(7)).toEqual({ order: [web("t1"), FILES, web("t2")], active: web("t2") });
  });

  it("弹窗关闭回到来源；没有来源回到相邻", () => {
    mirror.tabs = [tab("t1"), tab("t2", 7, "t1")];
    store().show(7, FILES);
    store().show(7, web("t2"));
    push([tab("t1")]);
    expect(dock(7).active).toBe(web("t1"));

    mirror.tabs = [tab("t1"), tab("t3")];
    store().show(7, web("t1"));
    push([tab("t3")]);
    expect(dock(7)).toEqual({ order: [FILES, web("t3")], active: FILES });
  });

  it("后台网页开出的弹窗、Agent 新开的网页都不激活，也不展开面板", () => {
    mirror.tabs = [tab("t1"), tab("t2")];
    store().show(7, web("t1"));
    store().collapse();
    push([tab("t1"), tab("t2"), tab("t3", 7, "t2"), tab("t4")]);
    expect(dock(7).active).toBe(web("t1"));
    expect(store().open).toBe(false);
  });

  it("激活项不是网页时不跟随", () => {
    mirror.tabs = [tab("t1")];
    store().show(7, FILES);
    push([tab("t1"), tab("t2", 7, "t1")]);
    expect(dock(7).active).toBe(FILES);
  });

  it("首份镜像（previous=null）不动：刷新后宿主里早就开着的弹窗不是刚开出来的", () => {
    store().show(7, web("t1"));
    const before = store().bySession;
    push([tab("t1"), tab("t2", 7, "t1")], null);
    expect(store().bySession).toBe(before);
  });

  it("各会话独立判定", () => {
    mirror.tabs = [tab("t1", 7), tab("t2", 8)];
    store().show(7, web("t1"));
    store().show(8, web("t2"));
    push([tab("t1", 7), tab("t2", 8), tab("t3", 8, "t2")]);
    expect(dock(7).active).toBe(web("t1"));
    expect(dock(8).active).toBe(web("t3"));
  });
});

describe("dockViewOf", () => {
  it("收起为 null；展开时为激活键，没有激活项或没有标签组为 picker", () => {
    expect(dockViewOf(store(), 7)).toBeNull();
    store().show(7, FILES);
    expect(dockViewOf(store(), 7)).toBe(FILES);
    expect(dockViewOf(store(), 8)).toBe("picker");
    store().close(7, FILES);
    expect(dockViewOf(store(), 7)).toBe("picker");
    store().collapse();
    expect(dockViewOf(store(), 7)).toBeNull();
  });
});
