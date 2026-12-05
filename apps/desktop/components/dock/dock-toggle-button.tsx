import { PanelRightIcon } from "lucide-react";

import { TitlebarAction } from "@/components/layout/titlebar-action";
import { useDockStore } from "@/lib/dock/dock-store";
import { withShortcut } from "@/lib/keyboard/shortcuts";

/**
 * 页头最右的停靠区开关：只在面板收起时出现。面板展开时由面板头部的收起钮占同一个位置、用同一个图标，
 * 所以开与收看起来是同一个按钮。
 */
export function DockToggleButton() {
  return (
    <TitlebarAction
      icon={PanelRightIcon}
      tooltip={withShortcut("打开右侧面板", "toggleDock")}
      aria-label="打开右侧面板"
      onClick={() => useDockStore.getState().toggle()}
    />
  );
}
