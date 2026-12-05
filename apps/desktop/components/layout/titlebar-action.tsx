import { forwardRef, type ReactNode } from "react";
import type { LucideIcon } from "lucide-react";

import { TooltipIconButton, type TooltipIconButtonProps } from "@/components/ui/tooltip-icon-button";
import { cn } from "@/lib/utils";

/**
 * 标题栏一行（页头与右侧面板头部）按钮的悬停与菜单展开底色。强度取 `--icon-button-hover`，与侧栏图标按钮同一个值：
 * 同一行里的按钮悬停起来一样深。文字按钮（面板头部的「显示会话」）也用它。按钮 ghost 变体另有 `dark:hover:` 底色，
 * 需同名变体才能覆盖；强度在深色下已由变量自己切换。
 */
export const TITLEBAR_HOVER_CLASS = "hover:bg-(--icon-button-hover) dark:hover:bg-(--icon-button-hover) aria-expanded:bg-(--icon-button-hover) data-[state=open]:bg-(--icon-button-hover)";

/**
 * 标题栏一行的图标按钮：页头的终端、会话侧栏、面板开关，右侧面板头部的 `+`、铺满、收起。按钮尺寸、图标尺寸与底色
 * 只在这里定；面板收起钮与页头面板开关在同一位置互相替换，必须是同一个样子。
 *
 * 状态点等角标作为 `children` 传入（按钮自带 `relative`）。按下态由 `aria-pressed` 同时驱动样式。
 */
export const TitlebarAction = forwardRef<HTMLButtonElement, Omit<TooltipIconButtonProps, "children"> & {
  icon: LucideIcon;
  children?: ReactNode;
}>(({ icon: Icon, children, className, ...rest }, ref) => (
  <TooltipIconButton ref={ref} {...rest}
    className={cn("relative size-8 shrink-0", TITLEBAR_HOVER_CLASS, rest["aria-pressed"] && "bg-muted text-foreground", className)}>
    <Icon className="size-[18px]" aria-hidden="true" />
    {children}
  </TooltipIconButton>
));

TitlebarAction.displayName = "TitlebarAction";
