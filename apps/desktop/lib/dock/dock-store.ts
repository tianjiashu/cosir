import { useMemo } from "react";
import { create } from "zustand";

import { BrowserTabFollow } from "@/lib/browser/browser-tab-follow";
import { RemovalRegistry, sessionRemoval } from "@/lib/removal/removal-registry";
import { displayedBrowserTabIds, onBrowserTabsChange, useDisplayedBrowserTabs } from "@/lib/browser/host-state-store";
import { BrowserDockTab, DockTab } from "./dock-tab";
import { neighborAfterRemoval, projectDockKeys } from "./dock-tab-projection";

/** 一个会话的标签组：标签条上的顺序与激活项（键见 `DockTab`）。 */
type SessionDock = {
  readonly order: readonly string[];
  /** null：显示选择页。 */
  readonly active: string | null;
};

const EMPTY_SESSION_DOCK: SessionDock = { order: [], active: null };

type DockState = {
  /** 面板展开；收起时内容仍挂着（隐藏），回来原样。 */
  open: boolean;
  /** 面板铺满对话列；切换标签时保持，收起或还原时复位。 */
  maximized: boolean;
  /** 按会话（聚焦的对话 Session）存放标签组；只是界面状态，不持久化。 */
  bySession: Readonly<Record<number, SessionDock>>;
  /** 打开或激活一个标签并展开面板：入口（菜单、链接、卡片、侧栏摘要）都经这里。 */
  show: (sessionId: number, key: string) => void;
  /** 只切换激活项，不改开合。 */
  activate: (sessionId: number, key: string) => void;
  /** 移除标签（只是入口）；关的是激活项时激活相邻的，没有了就回到选择页。关网页由调用方另行请宿主关闭，网页键随镜像消失。 */
  close: (sessionId: number, key: string) => void;
  toggle: () => void;
  collapse: () => void;
  setMaximized: (maximized: boolean) => void;
};

/**
 * 右侧停靠区：开合、铺满，与按会话的顶层标签组。标签只是定位器（见 `DockTab`），内容事实各归其主；浏览器标签的
 * 存在性只来自宿主镜像，这里每次写入前经 `projectDockKeys` 物化顺序，从不另存一份网页列表。
 *
 * Agent 新开的网页只会出现在末尾，从不因此成为激活项：激活只来自用户动作（入口经 `show`、点标签），以及
 * 「正被看着的网页开出弹窗 / 关闭后回到来源」（`BrowserTabFollow`）。宽度是持久偏好，在 `lib/layout/preferences`。
 */
export const useDockStore = create<DockState>()((set) => {
  const updateSession = (sessionId: number, change: (dock: SessionDock, visible: string[]) => SessionDock) => set((state) => {
    const dock = state.bySession[sessionId] ?? EMPTY_SESSION_DOCK;
    const visible = projectDockKeys(dock.order, displayedBrowserTabIds(sessionId));
    return { bySession: { ...state.bySession, [sessionId]: change({ ...dock, order: visible }, visible) } };
  });
  return {
    open: false,
    maximized: false,
    bySession: {},
    show: (sessionId, key) => {
      updateSession(sessionId, (dock) => ({ order: dock.order.includes(key) ? dock.order : [...dock.order, key], active: key }));
      set({ open: true });
    },
    activate: (sessionId, key) => updateSession(sessionId, (dock) => ({ ...dock, active: key })),
    close: (sessionId, key) => updateSession(sessionId, (dock, visible) => ({
      // 浏览器标签的存在性归宿主：这里只挪走激活项，键留在原位，镜像不再有它时投影自然略过；
      // 先删键的话，宿主推送前投影会把它追加到末尾，关闭失败时它就永久换了位置。
      order: BrowserDockTab.isKey(key) ? dock.order : dock.order.filter((candidate) => candidate !== key),
      active: dock.active === key ? neighborAfterRemoval(visible, key) : dock.active,
    })),
    toggle: () => set((state) => (state.open ? { open: false, maximized: false } : { open: true })),
    collapse: () => set({ open: false, maximized: false }),
    setMaximized: (maximized) => set({ maximized }),
  };
});

// 会话删除后丢掉它的标签组；本机文件夹浏览器随之经 `file-browser-store` 的停靠区对账释放。
sessionRemoval.register("dock", (isGone) => {
  const { kept, released } = RemovalRegistry.partition(useDockStore.getState().bySession, isGone);
  if (released.length) useDockStore.setState({ bySession: kept });
  return released;
});

/** 一个会话此刻在标签条上的标签（按显示顺序）与激活项；激活项失效时视为选择页。 */
export function useSessionDockTabs(sessionId: number | null): { tabs: DockTab[]; active: DockTab | null } {
  const dock = useDockStore((state) => (sessionId === null ? EMPTY_SESSION_DOCK : state.bySession[sessionId] ?? EMPTY_SESSION_DOCK));
  const browserTabs = useDisplayedBrowserTabs(sessionId);
  return useMemo(() => {
    const keys = projectDockKeys(dock.order, browserTabs.map((tab) => tab.tabId));
    const tabs = keys.map((key) => DockTab.fromKey(key));
    const active = tabs.find((tab) => tab.key === dock.active) ?? null;
    return { tabs, active };
  }, [browserTabs, dock]);
}

/**
 * 一个会话的停靠区「此刻在看什么」：收起时为 null，否则为激活标签的键（选择页为 `picker`）。只给需要感知
 * 「用户换了看的东西」的一次性意图用（文件导航作废），值变了就作废。
 */
export function dockViewOf(state: Pick<DockState, "open" | "bySession">, sessionId: number): string | null {
  if (!state.open) return null;
  return state.bySession[sessionId]?.active ?? "picker";
}

// 正被看着的网页开出弹窗时跟过去、关闭后回到来源或相邻标签。只看每个会话当前激活的那个浏览器标签。
onBrowserTabsChange((next, previous) => {
  if (previous === null) return;
  const { bySession } = useDockStore.getState();
  let changed = false;
  const updated: Record<number, SessionDock> = { ...bySession };
  for (const [id, dock] of Object.entries(bySession)) {
    if (dock.active === null || !BrowserDockTab.isKey(dock.active)) continue;
    const sessionId = Number(id);
    const activeTabId = dock.active.slice(BrowserDockTab.PREFIX.length);
    const follow = BrowserTabFollow.of(activeTabId, previous, next);
    if (follow === null) continue;
    const displayedBefore = previous.filter((tab) => tab.displaySessionId === sessionId).map((tab) => tab.tabId);
    const displayedAfter = next.filter((tab) => tab.displaySessionId === sessionId).map((tab) => tab.tabId);
    const visibleBefore = projectDockKeys(dock.order, displayedBefore);
    const visibleAfter = projectDockKeys(visibleBefore, displayedAfter);
    const active = follow.tabId !== null
      ? BrowserDockTab.keyOf(follow.tabId)
      : neighborAfterRemoval(visibleBefore, dock.active);
    updated[sessionId] = { order: visibleAfter, active: active !== null && visibleAfter.includes(active) ? active : visibleAfter.at(-1) ?? null };
    changed = true;
  }
  if (changed) useDockStore.setState({ bySession: updated });
});
