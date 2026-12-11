import { useState, type ReactNode } from "react";

import { ClampedContent } from "@/components/ui/clamped-content";
import { cn } from "@/lib/utils";

/** 工具详情收起后的高度（px）：约一屏的三分之一，长列表、长 diff、长文本都先给这么多。 */
const DETAIL_BUDGET_HEIGHT = 384;

/**
 * 工具详情的高度上限（收起规则见 `ClampedContent`）。
 *
 * 只管高度。条数与体积的上限在后端（列表 `limit` 上限、patch 超限不下发），这里不截数据，避免「前端看不到、
 * 后端照样整份下发」。横向仍可滚动（diff 长行）。开合是这块详情的阅读状态，不进开合 store：详情首次展开后保留 DOM
 * （`DeferredDetail`），收起整条调用再打开时沿用。
 */
export function DetailBudget({ children, className, anchor }: { children: ReactNode; className?: string; anchor?: "start" | "end" }) {
  const [open, setOpen] = useState(false);
  return (
    <div data-slot="detail-budget">
      <ClampedContent limit={DETAIL_BUDGET_HEIGHT} open={open} onOpenChange={setOpen} anchor={anchor} className={cn("overflow-x-auto overflow-y-hidden", className)}>
        {children}
      </ClampedContent>
    </div>
  );
}
