import { Fragment, forwardRef, type ReactNode } from "react";
import { Link } from "react-router-dom";
import { ChevronRightIcon, type LucideIcon } from "lucide-react";

import { TooltipIconButton, type TooltipIconButtonProps } from "@/components/ui/tooltip-icon-button";
import { cn } from "@/lib/utils";

export type Crumb = { label: string; to?: string };

/**
 * 主区域唯一的页面头部：左侧面包屑（当前位置），中部状态，右侧操作。
 *
 * 所有页面（对话、系统配置、工作区配置、会话观测）都通过 AppLayout 渲染它，
 * 页面自身不再各写标题栏或「返回」按钮——返回由面包屑承担。
 * 最后一项是当前页，渲染为 aria-current="page" 的标题，过长时截断并保留完整 title。
 *
 * 头部位于窗口最上方一行，整行是标题栏拖动区（可点击元素由 globals.css 的 app-drag-region 规则排除）。
 * 左右内边距读 `--header-inset-left/right`：由 AppLayout 按「此刻谁在窗口左上 / 右上角」
 * （红绿灯、Windows 窗口按钮、停靠卡片）换算，头部自身不判断平台与布局。
 */
export function PageHeader({
  crumbs,
  actions,
  leading,
  className,
}: {
  crumbs: Crumb[];
  actions?: ReactNode;
  /** 面包屑前的控件（侧栏隐藏时的侧栏开关）；作为本行拖动区的后代才能被点击。 */
  leading?: ReactNode;
  className?: string;
}) {
  return (
    <header className={cn("app-drag-region flex h-14 shrink-0 items-center gap-3 pr-[max(1rem,var(--header-inset-right,0px))] pl-[max(1rem,var(--header-inset-left,0px))]", className)}>
      {leading}
      <nav aria-label="当前位置" className="min-w-0 flex-1">
        <ol className="flex min-w-0 items-center gap-1.5 text-sm">
          {crumbs.map((crumb, index) => {
            const last = index === crumbs.length - 1;
            return (
              <Fragment key={`${crumb.label}-${index}`}>
                {index > 0 && <ChevronRightIcon aria-hidden="true" className="text-muted-foreground size-3.5 shrink-0" />}
                <li className={cn("min-w-0", last ? "flex-1" : "shrink-0")}>
                  {last ? (
                    <span aria-current="page" title={crumb.label} className="block truncate font-medium">{crumb.label}</span>
                  ) : crumb.to ? (
                    <Link to={crumb.to} className="text-muted-foreground hover:text-foreground focus-ring block max-w-48 truncate rounded-sm">{crumb.label}</Link>
                  ) : (
                    <span className="text-muted-foreground block max-w-48 truncate">{crumb.label}</span>
                  )}
                </li>
              </Fragment>
            );
          })}
        </ol>
      </nav>
      {actions && <div className="flex shrink-0 items-center gap-1">{actions}</div>}
    </header>
  );
}

/**
 * 页头右侧的一个入口按钮（终端、浏览器、文件、会话侧栏、工作台）。按钮与图标尺寸只在这里定，入口之间不各写一份；
 * 状态点、状态线等角标作为 `children` 传入（按钮自带 `relative`）。按下态由 `aria-pressed` 同时驱动样式。
 */
export const PageHeaderAction = forwardRef<HTMLButtonElement, Omit<TooltipIconButtonProps, "children"> & {
  icon: LucideIcon;
  children?: ReactNode;
}>(({ icon: Icon, children, className, ...rest }, ref) => (
  <TooltipIconButton ref={ref} {...rest}
    className={cn("relative size-8", rest["aria-pressed"] && "bg-muted text-foreground", className)}>
    <Icon className="size-[18px]" aria-hidden="true" />
    {children}
  </TooltipIconButton>
));

PageHeaderAction.displayName = "PageHeaderAction";
