import { cn } from "@/lib/utils";

/**
 * 停靠区头部：标题栏一行，高度与对话页头（`page-header.tsx` 的 h-14）一致，两边底线因此对齐；右侧给 Windows 窗口按钮
 * 让位的值与页头相同，收起按钮因此与页头的面板开关落在同一点。底线画在 ::after 上而不是 border：不占高度，头部里的控件
 * 与页头上的同一控件竖直位置完全一致（铺满时侧栏开关在两处之间切换）。可交互元素都在这个拖动区里（AGENTS.md「窗口外框」）。
 */
export const DOCK_HEADER_CLASS = "app-drag-region flex h-14 shrink-0 items-center gap-1 relative after:bg-border after:pointer-events-none after:absolute after:inset-x-0 after:bottom-0 after:h-px pr-[max(1rem,var(--titlebar-inset-right))]";

/**
 * 停靠区的顶层标签：选中是浮起的白底圆角块（`shadow-raised`），未选中无底（对照 Claude 桌面版的右侧面板）。
 * 末尾固定留出关闭钮的位置（右内边距小一些，留位本身补上视觉间距）：关闭钮只在这个位置里显隐，不压在标题上，
 * 悬停时标签宽度也不变。
 */
export function dockTabClass(active: boolean) {
  return cn(
    "relative flex h-9 max-w-56 shrink-0 items-center gap-1 rounded-lg pr-1.5 pl-3 text-sm outline-none select-none",
    "has-[:focus-visible]:ring-ring/50 has-[:focus-visible]:ring-2",
    active
      ? "bg-background text-foreground shadow-raised"
      : "text-muted-foreground hover:text-foreground hover:bg-foreground/7",
  );
}

/** 标签上的关闭钮：占标签末尾的固定位置，悬停或键盘聚焦标签时出现（`data-reveal`，规则见 globals.css）。 */
export const DOCK_TAB_CLOSE_CLASS = "text-muted-foreground hover:text-foreground hover:bg-foreground/7 flex size-5 shrink-0 items-center justify-center rounded-md";

/** 空面板选择页的一行：悬停底色比标签深一档（前景色 10.5%），对照 Claude 桌面版。 */
export const DOCK_PICKER_ROW_CLASS = "hover:bg-foreground/[10.5%] focus-visible:ring-ring/50 flex h-11 w-full items-center gap-3 rounded-lg px-3 text-left text-sm outline-none focus-visible:ring-2 disabled:opacity-50";
