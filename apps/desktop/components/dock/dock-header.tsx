import { Maximize2Icon, Minimize2Icon, PanelRightIcon } from "lucide-react";
import type { ReactNode } from "react";

import { Button } from "@/components/ui/button";
import { TITLEBAR_HOVER_CLASS, TitlebarAction } from "@/components/layout/titlebar-action";
import type { DockTab } from "@/lib/dock/dock-tab";
import { useDockStore } from "@/lib/dock/dock-store";
import { withShortcut } from "@/lib/keyboard/shortcuts";
import { cn } from "@/lib/utils";
import { DockAddMenu } from "./dock-add-menu";
import { DockTabStrip } from "./dock-tab-strip";
import { DOCK_HEADER_CLASS } from "./dock-tokens";

/**
 * 停靠区头部（标题栏一行）：左侧标签条与 `+`，右侧铺满与收起。铺满与收起是面板的常驻控件，只随开合与铺满变、不随有没有
 * 标签变：铺满跨标签、跨会话保持，按标签显隐会凑出「面板铺满、对话区藏着、却没有还原入口」；选择页头部因此有意偏离
 * Claude 桌面版。铺满时铺满钮换成「显示会话」文字按钮；铺满且侧栏不可见时，侧栏开关由这里渲染在左上角（`leading`），
 * 左侧给红绿灯让位与页头同值，开关位置不变。
 */
export function DockHeader({ sessionId, workspaceId, tabs, active, maximized, leading }: {
  sessionId: number;
  workspaceId: number | null;
  tabs: readonly DockTab[];
  active: DockTab | null;
  maximized: boolean;
  leading?: ReactNode;
}) {
  const dock = useDockStore.getState();
  return (
    <div
      data-slot="dock-header"
      className={cn(DOCK_HEADER_CLASS, leading ? "gap-3 pl-[max(1rem,var(--titlebar-inset-left))]" : "pl-3")}
    >
      {leading}
      <div className="flex min-w-0 flex-1 items-center gap-1">
        <DockTabStrip sessionId={sessionId} workspaceId={workspaceId} tabs={tabs} active={active} />
        <DockAddMenu sessionId={sessionId} />
      </div>
      <div className="flex shrink-0 items-center gap-1">
        {maximized ? (
          <Button type="button" variant="ghost" size="sm" className={cn("h-8 gap-1.5 px-2 text-sm font-normal", TITLEBAR_HOVER_CLASS)} onClick={() => dock.setMaximized(false)}>
            <Minimize2Icon className="size-4" aria-hidden="true" />
            显示会话
          </Button>
        ) : (
          <TitlebarAction icon={Maximize2Icon} tooltip="铺满" aria-label="铺满右侧面板" onClick={() => dock.setMaximized(true)} />
        )}
        <TitlebarAction icon={PanelRightIcon} tooltip={withShortcut("收起", "toggleDock")} aria-label="收起右侧面板" onClick={() => dock.collapse()} />
      </div>
    </div>
  );
}
