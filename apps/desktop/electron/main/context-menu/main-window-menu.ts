import type { BrowserWindow } from "electron";

import { logDesktopEvent } from "../desktop-log";
import { editEntries, joinGroups, popupMenu, type EditCommand, type EditContext, type MenuEntry } from "./menu-entries";

/**
 * 主窗口的原生右键菜单：只给页面自己不管的地方兜底。
 *
 * Electron 的 `context-menu` 只在页面没有处理右键时才会到这里：应用自己的右键菜单（radix ContextMenu）会对
 * `contextmenu` 事件 `preventDefault`，Chromium 因此不再请求原生菜单。所以这里不必知道哪些区域有应用菜单。
 * 兜底只给编辑类：可编辑区（输入框、编辑器）给撤销到全选；非编辑区有选中文字时给「复制」；其余不弹——应用不是网页，
 * 后退、查看源代码之类在这里没有意义。
 */
export function installMainWindowMenu(window: BrowserWindow): void {
  const contents = window.webContents;
  contents.on("context-menu", (_event, params) => {
    const entries = mainWindowMenuEntries(params);
    if (entries.length === 0) return;
    popupMenu(entries, window, (command) => {
      contents[command]();
      logDesktopEvent("INFO", "main_window", "main_window_menu_command", { command });
    });
  });
}

/** 右键处该出的条目（纯函数）：可编辑区六项按 `editFlags` 置灰，非编辑区有选中文字只给复制。 */
export function mainWindowMenuEntries(context: EditContext): MenuEntry<EditCommand>[] {
  if (context.isEditable) return joinGroups([editEntries(["undo", "redo"], context), editEntries(["cut", "copy", "paste", "selectAll"], context)]);
  if (context.selectionText.trim()) return editEntries(["copy"], context);
  return [];
}
