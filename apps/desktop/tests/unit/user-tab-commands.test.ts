import { afterEach, describe, expect, it, vi } from "vitest";

import type { BrowserTabSummary } from "@/electron/shared/host-contract";

const { requestJson, open, navigate, close, notifyError, tabs } = vi.hoisted(() => ({
  requestJson: vi.fn(), open: vi.fn(), navigate: vi.fn(), close: vi.fn(), notifyError: vi.fn(),
  tabs: { current: [] as BrowserTabSummary[] },
}));
vi.mock("@/lib/http/client", () => ({ requestJson }));
vi.mock("@/lib/desktop-host", () => ({ desktopHost: { browser: { open, navigate, close } } }));
vi.mock("@/lib/logging/frontend-log", () => ({ frontendLog: vi.fn() }));
vi.mock("@/lib/notify", () => ({ notify: { error: notifyError } }));
vi.mock("@/lib/browser/host-state-store", () => ({
  displayedBrowserTabs: (sessionId: number) => tabs.current.filter((tab) => tab.displaySessionId === sessionId),
  displayedBrowserTabIds: (sessionId: number) => tabs.current.filter((tab) => tab.displaySessionId === sessionId).map((tab) => tab.tabId),
  onBrowserTabsChange: () => () => {},
  useDisplayedBrowserTabs: () => [],
}));

import { closeUserTab, openBlankUserTab, openUserTab } from "@/lib/browser/user-tab-commands";
import { useDockStore } from "@/lib/dock/dock-store";

const CONTEXT = { limits: { per_session: 5, total: 20 }, download_dir: "/ws/.cosir/downloads", display_session_id: 3 };

function tab(tabId: string, overrides: Partial<BrowserTabSummary> = {}): BrowserTabSummary {
  return { tabId, sessionId: 7, displaySessionId: 7, openerId: null, createdBy: "user", url: "about:blank", title: "", loading: false, crashed: false, dialog: null, agentBusy: false, operation: null, ...overrides };
}

afterEach(() => {
  vi.clearAllMocks();
  tabs.current = [];
  useDockStore.setState({ open: false, maximized: false, bySession: {} });
});

describe("openUserTab", () => {
  it("按 Session 现读后端给的上限、下载目录与显示会话交给宿主，并在显示会话的停靠区里激活新标签", async () => {
    requestJson.mockResolvedValue(CONTEXT);
    open.mockResolvedValue("t4");
    navigate.mockResolvedValue(undefined);

    await expect(openUserTab(7, "https://example.com")).resolves.toBe("t4");

    expect(requestJson).toHaveBeenCalledWith("/sessions/7/browser-context");
    expect(open).toHaveBeenCalledWith(7, { limits: { perSession: 5, total: 20 }, downloadDir: "/ws/.cosir/downloads", displaySessionId: 3 });
    expect(navigate).toHaveBeenCalledWith("t4", { url: "https://example.com" });
    expect(useDockStore.getState()).toMatchObject({ open: true, bySession: { 3: { active: "browser-tab:t4" } } });
  });

  // 潜在缺陷：开标签与首次导航绑成一次调用时，地址打不开就整个报「无法新开标签页」，可标签已经开出来、面板却没切过去。
  it("地址打不开时标签照样开出并激活，导航失败单独提示", async () => {
    requestJson.mockResolvedValue(CONTEXT);
    open.mockResolvedValue("t5");
    navigate.mockRejectedValue(new Error("加载失败"));

    await expect(openUserTab(7, "https://down.example")).resolves.toBe("t5");
    expect(useDockStore.getState().bySession[3]?.active).toBe("browser-tab:t5");
    await vi.waitFor(() => expect(notifyError).toHaveBeenCalledWith("页面打开失败", expect.anything()));
  });

  // 潜在缺陷：读不到上下文时仍带着空上限去开标签，绕过配置中心的约束。
  it("读取上下文失败时不开标签，错误交给调用方提示", async () => {
    requestJson.mockRejectedValue(new Error("Session 不存在"));
    await expect(openUserTab(7)).rejects.toThrow("Session 不存在");
    expect(open).not.toHaveBeenCalled();
  });
});

describe("openBlankUserTab", () => {
  // 潜在缺陷：反复点「+ → 浏览器」堆出一串空白页。
  it("这个会话页上已有用户开的、没在加载的空白页时只激活它，不新开", () => {
    tabs.current = [tab("t1", { url: "https://example.com" }), tab("t2"), tab("t9", { displaySessionId: 8 })];
    openBlankUserTab(7);
    expect(open).not.toHaveBeenCalled();
    expect(useDockStore.getState()).toMatchObject({ open: true, bySession: { 7: { active: "browser-tab:t2" } } });
  });

  it("Agent 开的空白页、正在加载的空白页与别的会话页上的空白页不复用", async () => {
    tabs.current = [tab("t1", { createdBy: "agent" }), tab("t2", { loading: true }), tab("t3", { displaySessionId: 8 })];
    requestJson.mockResolvedValue({ ...CONTEXT, display_session_id: 7 });
    open.mockResolvedValue("t4");
    openBlankUserTab(7);
    await vi.waitFor(() => expect(useDockStore.getState().bySession[7]?.active).toBe("browser-tab:t4"));
    expect(navigate).not.toHaveBeenCalled();
  });

  it("新开失败时就地提示", async () => {
    requestJson.mockRejectedValue(new Error("超出上限"));
    openBlankUserTab(7);
    await vi.waitFor(() => expect(notifyError).toHaveBeenCalledWith("无法新开标签页", expect.anything()));
  });
});

describe("closeUserTab", () => {
  it("请宿主关闭，失败时提示", async () => {
    close.mockRejectedValue(new Error("boom"));
    closeUserTab("t1");
    expect(close).toHaveBeenCalledWith("t1");
    await vi.waitFor(() => expect(notifyError).toHaveBeenCalledWith("关闭标签页失败", expect.anything()));
  });
});
