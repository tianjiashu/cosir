import { useMemo } from "react";

import { useElementSize } from "@/hooks/use-element-size";
import { openBlankUserTab } from "@/lib/browser/user-tab-commands";
import { desktopHost } from "@/lib/desktop-host";
import { WorkspaceFilesDockTab } from "@/lib/dock/dock-tab";
import { useDockStore } from "@/lib/dock/dock-store";
import { useAppHotkey } from "@/lib/keyboard/shortcuts";
import { DOCK_WIDTH, useLayoutPreferences } from "@/lib/layout/preferences";

/** 对话区至少留这么宽；停靠区再宽也不能把它挤没。 */
const MAIN_MIN_WIDTH = 400;

export type DockSizing = { width: number; minWidth: number; maxWidth: number; onWidthChange: (width: number) => void };

/**
 * 停靠区在 AppLayout 里的接线：此刻是否显示、是否铺满、显示宽度与快捷键。
 *
 * 停靠区只属于对话页（`conversation`）：去配置页或观测页时隐藏但不卸载，回来原样。宽度是全局偏好，窗口变窄时
 * 只在渲染时收窄显示值，不改写偏好；`containerRef` 挂在对话区与停靠区的共同容器上。
 */
export function useDockLayout({ sessionId, conversation }: { sessionId: number | null; conversation: boolean }) {
  const open = useDockStore((state) => state.open);
  const maximizedState = useDockStore((state) => state.maximized);
  const shown = conversation && sessionId !== null && open;

  useAppHotkey("toggleDock", () => useDockStore.getState().toggle(), { enabled: conversation && sessionId !== null });
  useAppHotkey("openWorkspaceFiles", () => {
    if (sessionId !== null) useDockStore.getState().show(sessionId, WorkspaceFilesDockTab.KEY);
  }, { enabled: conversation && sessionId !== null });
  useAppHotkey("newBrowserTab", () => {
    if (sessionId !== null) openBlankUserTab(sessionId);
  }, { enabled: conversation && sessionId !== null && desktopHost !== null });

  const [containerRef, { width: availableWidth }] = useElementSize<HTMLDivElement>();
  const preferred = useLayoutPreferences((state) => state.dockWidth);
  const setDockWidth = useLayoutPreferences((state) => state.setDockWidth);
  const sizing = useMemo((): DockSizing => {
    const maxWidth = Math.max(0, Math.min(DOCK_WIDTH.max, availableWidth - MAIN_MIN_WIDTH - 1));
    return { width: Math.min(preferred, maxWidth), minWidth: Math.min(DOCK_WIDTH.min, maxWidth), maxWidth, onWidthChange: setDockWidth };
  }, [availableWidth, preferred, setDockWidth]);

  return { shown, maximized: shown && maximizedState, containerRef, sizing };
}
