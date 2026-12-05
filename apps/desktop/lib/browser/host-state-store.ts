import { useEffect } from "react";
import { create } from "zustand";
import { useShallow } from "zustand/react/shallow";

import type { BrowserDownload, BrowserState, BrowserTabSummary } from "@/electron/shared/host-contract";
import { desktopHost } from "@/lib/desktop-host";
import { frontendLog } from "@/lib/logging/frontend-log";

/**
 * 内置浏览器状态（标签页与下载）的前端只读镜像。两者都是宿主事实（`electron/main/browser/browser-host.ts`），
 * 不进后端 snapshot、不进 localStorage：这里启动时读一次，之后只接宿主推送（每次都是完整状态），不轮询。
 * 不在桌面宿主中（浏览器开发、E2E）时始终为空。
 */
const EMPTY_STATE: BrowserState = { tabs: [], downloads: [] };

type BrowserHostStateStore = {
  state: BrowserState;
  replace: (state: BrowserState) => void;
};

const useBrowserHostStateStore = create<BrowserHostStateStore>()((set) => ({
  state: EMPTY_STATE,
  replace: (state) => set({ state }),
}));

let subscribed = false;

/** 整个页面生命周期只订阅一次；推送先注册再读初值，已收到推送时丢弃（更旧的）初值。 */
function ensureSubscription(): void {
  const host = desktopHost;
  if (subscribed || !host) return;
  subscribed = true;
  const { replace } = useBrowserHostStateStore.getState();
  let pushed = false;
  host.browser.onStateChanged((state) => {
    pushed = true;
    replace(state);
  });
  host.browser.state().then(
    (state) => {
      if (!pushed) replace(state);
    },
    (error: unknown) => {
      void frontendLog("ERROR", "browser_state_read_failed", "读取内置浏览器状态失败", { error });
    },
  );
}

/**
 * 订阅标签列表的每次替换（宿主推送或初值），带上替换前的列表，供需要比较前后变化的界面状态（停靠区的弹窗跟随、
 * 页头提醒的「没看过」）使用。镜像第一次拿到宿主状态时 `previous` 为 null：之前没有状态，而不是之前没有标签——
 * 刷新页面后宿主里早就开着的标签不能当成「刚开出来」。只观察镜像、不触发宿主订阅：镜像有人用时才会开始接推送。
 */
export function onBrowserTabsChange(
  listener: (tabs: readonly BrowserTabSummary[], previous: readonly BrowserTabSummary[] | null) => void,
): () => void {
  return useBrowserHostStateStore.subscribe((current, previous) => {
    if (current.state.tabs === previous.state.tabs) return;
    listener(current.state.tabs, previous.state === EMPTY_STATE ? null : previous.state.tabs);
  });
}

/**
 * 显示在某个会话页上的标签页（`displaySessionId`），按创建顺序：这个会话自己的，加上它委派出的子 Agent 的（分叉
 * 不算，它有自己的页）。停靠区标签条、页头提醒都按它；Agent 能操作哪些标签仍按所属 Session（宿主与后端判定）。
 */
export function useDisplayedBrowserTabs(sessionId: number | null): readonly BrowserTabSummary[] {
  useEffect(ensureSubscription, []);
  return useBrowserHostStateStore(useShallow((store) => store.state.tabs.filter((tab) => tab.displaySessionId === sessionId)));
}

/** 单个标签页；已关闭时为 undefined。 */
export function useBrowserTab(tabId: string): BrowserTabSummary | undefined {
  useEffect(ensureSubscription, []);
  return useBrowserHostStateStore((store) => store.state.tabs.find((tab) => tab.tabId === tabId));
}

/**
 * 显示在某个会话页上的最近下载（按触发标签的 `displaySessionId`），旧的在前：子 Agent 网页里的下载也出现在父会话的
 * 网页下方。下载仍归所属 Session，触发它的标签关掉后仍在。没有会话时为空。
 */
export function useDisplayedBrowserDownloads(sessionId: number | null): readonly BrowserDownload[] {
  useEffect(ensureSubscription, []);
  return useBrowserHostStateStore(useShallow((store) => store.state.downloads.filter((download) => download.displaySessionId === sessionId)));
}

/**
 * 显示在某个会话页上的标签（非 hook，供命令与停靠区在写入时读当下的值）。读的是镜像此刻的值；镜像只在有界面订阅时
 * 才接推送，停靠区的标签条一直订阅着，所以写入时它是新的。
 */
export function displayedBrowserTabs(sessionId: number): BrowserTabSummary[] {
  return useBrowserHostStateStore.getState().state.tabs.filter((tab) => tab.displaySessionId === sessionId);
}

/** 同上，只取 id，按创建顺序（停靠区物化标签顺序用）。 */
export function displayedBrowserTabIds(sessionId: number): string[] {
  return displayedBrowserTabs(sessionId).map((tab) => tab.tabId);
}
