import { getBrowserTabContext } from "@/lib/api/browser";
import { desktopHost } from "@/lib/desktop-host";
import { BrowserDockTab } from "@/lib/dock/dock-tab";
import { useDockStore } from "@/lib/dock/dock-store";
import { frontendLog } from "@/lib/logging/frontend-log";
import { notify } from "@/lib/notify";
import { displayedBrowserTabs } from "./host-state-store";

/**
 * 用户对内置浏览器标签的命令：新开、新开空白页、关闭。标签是宿主事实，停靠区标签条只是它的投影，所以这里只请宿主
 * 开 / 关，再把开出的标签摆到用户面前（停靠区 `show`）；关闭后标签条随镜像推送自然少一项，不另行改写停靠区。
 */

/**
 * 在 `sessionId` 里新开标签（可直接打开地址）。标签归这个 Session，Agent 经 `browser_tabs` 看得到也能操作，
 * 与交互终端「用户和 Agent 都能新建会话」一致。
 *
 * 上限、下载目录与显示会话的事实源都在后端（配置中心、Session 所在工作区、派生关系）：宿主不存配置，这里每次现读
 * `GET /sessions/{id}/browser-context` 随请求带给宿主，与 Agent 开标签受同样约束。读取失败或超出上限时抛出，由调用方
 * 提示；开出标签后就在它的显示会话的停靠区里激活它，地址打不开（不合法、加载失败）是这个标签上的事，单独提示
 * 「页面打开失败」，与在地址栏导航一致，不算开标签失败。
 */
export async function openUserTab(sessionId: number, url?: string): Promise<string> {
  const host = desktopHost!;
  const context = await getBrowserTabContext(sessionId);
  const tabId = await host.browser.open(sessionId, context);
  useDockStore.getState().show(context.displaySessionId, BrowserDockTab.keyOf(tabId));
  void frontendLog("INFO", "browser_tab_opened_by_user", "用户新开浏览器标签", { data: { sessionId, tabId, displaySessionId: context.displaySessionId } });
  if (url) {
    host.browser.navigate(tabId, { url }).catch((error: unknown) => {
      notify.error("页面打开失败", { error, fallback: "请检查地址后重试" });
    });
  }
  return tabId;
}

/**
 * 「+ → 浏览器」与快捷键：显示在这个会话页上、用户自己开的、还没导航的空白页已经有了就只激活它，否则新开一个。
 * 反复点不会堆出一串空白页；Agent 开的空白页不复用（它可能马上要导航）。失败在这里提示，调用方不用接。
 */
export function openBlankUserTab(displaySessionId: number): void {
  const blank = displayedBrowserTabs(displaySessionId).find((tab) => (
    tab.createdBy === "user" && !tab.loading && (tab.url === "" || tab.url === "about:blank")
  ));
  if (blank) {
    useDockStore.getState().show(displaySessionId, BrowserDockTab.keyOf(blank.tabId));
    return;
  }
  openUserTab(displaySessionId).catch((error: unknown) => notify.error("无法新开标签页", { error }));
}

/**
 * 关掉宿主里的标签页（Agent 也就看不到了），与在交互终端里关闭会话一致；关的是 Agent 开的标签时宿主把「用户关闭」
 * 记进标签日志。调用方只在标签条上有这个标签时调用，所以宿主必然在。
 */
export function closeUserTab(tabId: string): void {
  desktopHost!.browser.close(tabId).then(
    () => {
      void frontendLog("INFO", "browser_tab_closed_by_user", "用户关闭浏览器标签", { data: { tabId } });
    },
    (error: unknown) => {
      void frontendLog("WARNING", "browser_tab_close_failed", "关闭浏览器标签失败", { data: { tabId }, error });
      notify.error("关闭标签页失败", { error });
    },
  );
}
