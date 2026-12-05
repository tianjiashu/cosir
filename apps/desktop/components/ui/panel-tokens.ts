import { cn } from "@/lib/utils";

/**
 * 面板（停靠区、终端面板）的头部一行：标题、标签或工具按钮。
 *
 * 刻意不画底线：头部与内容之间靠留白和底色分隔，与应用其余区域「不用结构分割线」一致。
 * 高度固定 h-11，各面板的头部因此对齐；需要拖动区或安全区让位的调用方自行追加。
 */
export const PANEL_HEADER_CLASS = "flex h-11 shrink-0 items-center gap-1 px-2";

/**
 * 终端面板标签页的外观：圆角药丸，选中态是浮起的白底（`shadow-raised`，与右侧面板顶层标签同一级浮起）。
 */
export function panelTabClass(active: boolean, className?: string) {
  return cn(
    "group flex h-8 min-w-0 shrink-0 items-center gap-1 rounded-md pr-1 pl-2 text-xs",
    active ? "bg-background text-foreground shadow-raised" : "text-muted-foreground hover:bg-muted/60 hover:text-foreground",
    className,
  );
}
