import { FolderIcon, GlobeIcon, ListTodoIcon, type LucideIcon } from "lucide-react";

import { openBlankUserTab } from "@/lib/browser/user-tab-commands";
import { desktopHost } from "@/lib/desktop-host";
import { BackgroundTasksDockTab, WorkspaceFilesDockTab } from "@/lib/dock/dock-tab";
import { useDockStore } from "@/lib/dock/dock-store";
import type { ShortcutId } from "@/lib/keyboard/shortcuts";

/**
 * 停靠区能添加的内容：空选择页与 `+` 菜单共用这一份。只列 Cosir 真有的能力；配置提议不在这里，它只从提议卡片打开。
 *
 * 「浏览器」每次都是新开一个网页（已有还没导航过的空白页时激活它）：已开的网页本来就在标签条上，不需要「去浏览器」。
 * 「文件」「后台任务」已开时只激活原标签，不重置它们的阅读状态。
 */
export type DockContentEntry = {
  id: "browser" | "workspace-files" | "background-tasks";
  label: string;
  icon: LucideIcon;
  shortcut?: ShortcutId;
  /** 菜单里用分隔线分开的组。 */
  group: number;
  /** 此刻不能用的原因；null 表示可用。 */
  unavailable: () => string | null;
  open: (sessionId: number) => void;
};

export const DOCK_CONTENT_CATALOG: readonly DockContentEntry[] = [
  {
    id: "browser",
    label: "浏览器",
    icon: GlobeIcon,
    shortcut: "newBrowserTab",
    group: 0,
    unavailable: () => (desktopHost === null ? "内置浏览器只在桌面应用中可用" : null),
    open: (sessionId) => openBlankUserTab(sessionId),
  },
  {
    id: "workspace-files",
    label: "文件",
    icon: FolderIcon,
    shortcut: "openWorkspaceFiles",
    group: 0,
    unavailable: () => null,
    open: (sessionId) => useDockStore.getState().show(sessionId, WorkspaceFilesDockTab.KEY),
  },
  {
    id: "background-tasks",
    label: "后台任务",
    icon: ListTodoIcon,
    group: 1,
    unavailable: () => null,
    open: (sessionId) => useDockStore.getState().show(sessionId, BackgroundTasksDockTab.KEY),
  },
];
