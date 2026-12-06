import type { ReactNode } from "react";

import { PanelResizeHandle } from "@/components/ui/panel-resize-handle";
import type { Workspace } from "@/lib/api/workspaces";
import { useSessionDockTabs } from "@/lib/dock/dock-store";
import { cn } from "@/lib/utils";
import { DockContentPicker } from "./dock-content-picker";
import { DockContents } from "./dock-contents";
import { DockHeader } from "./dock-header";
import type { DockSizing } from "./use-dock-layout";

/**
 * 右侧停靠区：贴边铺到窗口顶，与对话区之间只有一条 1px 竖线（对照 Claude 桌面版），不是浮动卡片。
 *
 * 展开、收起、铺满始终是同一个 `<aside>` 节点，只换宽度样式：换节点会卸载重挂内容，阅读状态与网页槽位都会丢。
 * 收起（含去配置页）时外层宽度收到 0 并隐藏，里层仍保持原宽度：不用 display:none，否则滚动位置清零、内容按 0 尺寸
 * 重新布局。拖宽热区贴着竖线、只向对话区一侧伸出——原生网页画面叠在 DOM 之上，伸进面板一侧会被网页吃掉指针；
 * 它从标题栏一行之下开始，因为标题栏一行是窗口拖动区，热区在那里按下会变成拖窗口（Playwright 测不出，见 AGENTS.md）。
 * `data-dock-panel` 只在显示时出现，页头据此不再给窗口按钮让位（`app-layout.tsx`）。
 *
 * `notice` 是头部之下、内容之上的一行：铺满时主区隐藏，后端状态横幅跟着可见的主表面走，由 `AppLayout` 传入；
 * 平时为空，不留占位。
 */
export function Dock({ sessionId, workspace, shown, maximized, sizing, leading, notice }: {
  sessionId: number;
  workspace: Workspace | undefined;
  shown: boolean;
  maximized: boolean;
  sizing: DockSizing;
  /** 铺满且侧栏不可见时由头部渲染的侧栏开关。 */
  leading?: ReactNode;
  /** 头部之下的一行（铺满时的后端状态横幅）。 */
  notice?: ReactNode;
}) {
  const { tabs, active } = useSessionDockTabs(sessionId);
  return (
    <aside
      aria-label="右侧面板"
      data-dock
      {...(shown ? { "data-dock-panel": "" } : {})}
      inert={!shown}
      aria-hidden={!shown || undefined}
      style={maximized ? undefined : { width: shown ? sizing.width : 0 }}
      className={cn(
        "bg-background relative flex min-h-0 flex-col",
        maximized ? "min-w-0 flex-1" : "shrink-0 border-l",
        !shown && "invisible overflow-hidden border-l-0",
      )}
    >
      {!maximized && (
        <PanelResizeHandle
          className="hover:bg-ring/60 focus-visible:bg-ring/60 absolute top-14 bottom-0 -left-px z-raised w-1.5 -translate-x-full bg-transparent [&>svg]:hidden"
          label="调整右侧面板宽度"
          orientation="vertical"
          direction={-1}
          value={sizing.width}
          min={sizing.minWidth}
          max={sizing.maxWidth}
          onChange={sizing.onWidthChange}
        />
      )}
      <div className="flex min-h-0 w-full flex-1 flex-col" style={shown || maximized ? undefined : { width: sizing.width - 1 }}>
        <DockHeader sessionId={sessionId} workspaceId={workspace?.workspace_id ?? null} tabs={tabs} active={active} maximized={maximized} leading={leading} />
        {notice}
        <div className="relative min-h-0 flex-1">
          <DockContents sessionId={sessionId} workspace={workspace} tabs={tabs} active={active} shown={shown} />
          {active === null && <DockContentPicker sessionId={sessionId} />}
        </div>
      </div>
    </aside>
  );
}
