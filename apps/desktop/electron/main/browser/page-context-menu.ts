import { clipboard, type BaseWindow, type ContextMenuParams } from "electron";

import type { BrowserPageQuote } from "../../shared/host-contract";
import { QUOTE_TEXT_MAX, quoteLength } from "../../shared/quote-limits";
import { editEntries, joinGroups, popupMenu, type EditCommand, type EditContext, type MenuEntry } from "../context-menu/menu-entries";
import { logDesktopEvent } from "../desktop-log";
import { isExternalUrl, openExternalUrl } from "../external-url";
import { showFailureNotice } from "../failure-notice";
import type { BrowserTab } from "./browser-tab";

type PageCommand =
  | "back" | "forward" | "reload"
  | "copyLink" | "openLinkExternally"
  | "copyImage" | "copyImageUrl"
  | "quoteSelection"
  | "copyPageUrl";

export type PageMenuAction = EditCommand | PageCommand;

/** 右键处的事实（`ContextMenuParams` 的子集）加上标签此刻的状态。 */
export type PageMenuContext = EditContext & Pick<ContextMenuParams, "linkURL" | "srcURL" | "mediaType" | "hasImageContents" | "pageURL"> & {
  canGoBack: boolean;
  canGoForward: boolean;
  /** Agent 的修改操作正在这个标签上执行（`BrowserTab.operation`）：会改页面内容的编辑命令置灰。 */
  agentModifying: boolean;
};

/**
 * 内置浏览器网页的右键菜单条目（纯函数）。像 Chrome 一样按右键处出一组：链接、图片、选中文字、可编辑区；都不是时才给
 * 导航（后退、前进、重新加载）与复制网址。
 *
 * 与 Agent 的修改操作不冲突（AGENTS.md「标签拥有页面修改操作」）：只读的复制任何时候都可用；剪切、粘贴、撤销式的
 * 编辑会改页面，Agent 的修改操作在执行时置灰，点选时 Agent 仍在修改则不执行并说明（`runPageMenuAction`），空闲时执行并
 * 记作用户输入（`BrowserTab.userEdited`）；后退、前进、重新加载
 * 与地址栏同一条路（`BrowserHost.userNavigate`），先停下 Agent 的操作、由它说明原因，再经标签的修改槽位执行。
 */
export function pageMenuEntries(context: PageMenuContext): MenuEntry<PageMenuAction>[] {
  const item = (action: PageMenuAction, label: string, enabled = true): MenuEntry<PageMenuAction> => ({ kind: "item", action, label, enabled });
  const selected = context.selectionText.trim() !== "";
  const link: MenuEntry<PageMenuAction>[] = context.linkURL
    ? [item("copyLink", "复制链接地址"), ...(isExternalUrl(context.linkURL) ? [item("openLinkExternally", "用默认浏览器打开链接")] : [])]
    : [];
  const image: MenuEntry<PageMenuAction>[] = context.mediaType === "image"
    ? [
      item("copyImage", "复制图片", context.hasImageContents),
      // data URL 可能有几 MB，复制进剪贴板没有用处。
      ...(context.srcURL && !context.srcURL.startsWith("data:") ? [item("copyImageUrl", "复制图片地址")] : []),
    ]
    : [];
  const text: MenuEntry<PageMenuAction>[] = context.isEditable
    ? [
      ...editEntries(["cut"], context, context.agentModifying),
      ...editEntries(["copy"], context),
      ...editEntries(["paste", "selectAll"], context, context.agentModifying),
    ]
    : selected ? editEntries(["copy"], context) : [];
  // 太长的摘录收不下，没有这一项（与应用里选中文字的浮条同一个上限）。
  const quote = selected && quoteLength(context.selectionText.trim()) <= QUOTE_TEXT_MAX ? [item("quoteSelection", "摘录")] : [];
  const specific = joinGroups([link, image, [...text, ...quote]]);
  if (specific.length > 0) return specific;
  return joinGroups([
    [item("back", "后退", context.canGoBack), item("forward", "前进", context.canGoForward), item("reload", "重新加载")],
    // 空白页没有网址可复制（地址栏旁的「复制网址」同样不出现）。
    context.pageURL === "about:blank" ? [] : [item("copyPageUrl", "复制网址")],
  ]);
}

/** 菜单动作要用到的宿主能力，由 `BrowserHost` 提供（导航要经它停下 Agent 的操作，推送要经它发给主窗口）。 */
export type PageMenuHost = {
  window: () => BaseWindow | undefined;
  navigate: (tab: BrowserTab, action: "back" | "forward" | "reload") => Promise<void>;
  pageQuote: (quote: BrowserPageQuote) => void;
};

/** 在标签上弹出右键菜单并执行选中的动作；失败记日志。 */
export function showPageContextMenu(tab: BrowserTab, params: ContextMenuParams, host: PageMenuHost): void {
  const contents = tab.contents;
  const history = contents.navigationHistory;
  const entries = pageMenuEntries({
    ...params,
    canGoBack: history.canGoBack(),
    canGoForward: history.canGoForward(),
    agentModifying: tab.operation !== null,
  });
  popupMenu(entries, host.window(), (action) => {
    logDesktopEvent("INFO", "browser", "browser_page_menu_action", { tab_id: tab.tabId, session_id: tab.sessionId, action });
    void runPageMenuAction(tab, params, action, host).catch((error: unknown) => {
      logDesktopEvent("WARNING", "browser", "browser_page_menu_action_failed", { tab_id: tab.tabId, action }, error);
    });
  });
}

async function runPageMenuAction(tab: BrowserTab, params: ContextMenuParams, action: PageMenuAction, host: PageMenuHost): Promise<void> {
  const contents = tab.contents;
  if (contents.isDestroyed()) return;
  switch (action) {
    case "back":
    case "forward":
    case "reload":
      return host.navigate(tab, action);
    case "cut":
    case "paste":
    case "selectAll":
    case "undo":
    case "redo":
      // 弹出时的置灰只是那一刻的状态：原生菜单开着时 Agent 照常工作，用户点选前它可能已开始修改。执行时以
      // `tab.operation` 为准，不把用户的编辑插进 Agent 正在结算的操作里（AGENTS.md「标签拥有页面修改操作」）。
      if (tab.operation !== null) {
        logDesktopEvent("INFO", "browser", "browser_page_menu_edit_refused", { tab_id: tab.tabId, action, reason: "agent_modifying" });
        await showFailureNotice(host.window(), "Agent 正在操作这个网页", "等它这一步做完再试。");
        return;
      }
      // 改页面的编辑命令与键盘输入同等看待：Agent 紧接着的修改以 USER_ACTIVE 被挡住，下次观察时得知用户动过。
      tab.userEdited();
      contents[action]();
      return;
    case "copy":
      contents.copy();
      return;
    case "copyLink":
      return clipboard.writeText(params.linkURL);
    case "openLinkExternally":
      return openExternalUrl(params.linkURL, host.window());
    case "copyImage":
      contents.copyImageAt(params.x, params.y);
      return;
    case "copyImageUrl":
      return clipboard.writeText(params.srcURL);
    case "copyPageUrl":
      return clipboard.writeText(contents.getURL());
    case "quoteSelection":
      host.pageQuote({ tabId: tab.tabId, sessionId: tab.displaySessionId, url: contents.getURL(), text: params.selectionText });
      return;
  }
}
