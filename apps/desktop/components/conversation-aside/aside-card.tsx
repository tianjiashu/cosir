import { useSortable } from "@dnd-kit/sortable";
import { CSS } from "@dnd-kit/utilities";
import { GripVerticalIcon } from "lucide-react";

import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "@/components/ui/collapsible";
import { DisclosureChevron } from "@/components/ui/disclosure-chevron";
import { useConversationAsideStore, type AsideCardId } from "@/lib/conversation-aside/conversation-aside-store";
import { cn } from "@/lib/utils";

import { CONVERSATION_ASIDE_CARDS } from "./aside-card-registry";

/**
 * 侧栏里一张卡片的外壳（平铺，相邻两张之间一条细线，对齐 Claude Code 右栏的分段；拖动时才浮起）：标题行（折叠开关 + 卡片级操作 + 摘要）、拖拽手柄与正文，所有卡片共用。
 *
 * 标题行最右是一个位置、两样东西（原位替换）：平时是摘要，悬停这一行或键盘聚焦时摘要让位给拖拽手柄，行宽不变。
 * 只有手柄能拖（整行可拖会让点标题折叠时误拖），键盘排序由 dnd-kit 提供（空格拿起、方向键移动、空格放下）。
 * 折叠箭头在折叠时常显（它收着内容），展开后悬停才出现。折叠状态是全局偏好，见 `useConversationAsideStore`。
 */
export function AsideCard({ id, sessionId }: { id: AsideCardId; sessionId: number }) {
  const { title, useHasContent, Summary, Actions, Body } = CONVERSATION_ASIDE_CARDS[id];
  const hasContent = useHasContent(sessionId);
  const collapsed = useConversationAsideStore((state) => state.collapsed[id] ?? false);
  const setCollapsed = useConversationAsideStore((state) => state.setCollapsed);
  const { attributes, listeners, setNodeRef, setActivatorNodeRef, transform, transition, isDragging } = useSortable({ id });
  if (!hasContent) return null;

  return (
    <section
      ref={setNodeRef}
      // 只取位移：dnd-kit 拖动时给的缩放是「变成目标卡片那么高」，各卡高度不同，套用会把卡片压扁或拉长。
      style={{ transform: CSS.Translate.toString(transform), transition }}
      aria-label={title}
      data-aside-card={id}
      className={cn(
        "relative rounded-xl px-2 py-3 text-sm",
        // 分隔线画在后一张上、与文字同宽；没有内容的卡片不渲染，所以不会多出一条。
        "before:border-border before:absolute before:inset-x-2 before:top-0 [section+&]:before:border-t",
        isDragging && "bg-background z-raised shadow-panel before:invisible",
      )}
    >
      <Collapsible open={!collapsed} onOpenChange={(open) => setCollapsed(id, !open)}>
        <div data-reveal-scope className="flex items-center gap-1">
          <CollapsibleTrigger className="flex h-6 min-w-0 flex-1 items-center gap-1.5 outline-none focus-visible:underline">
            {title}
            <DisclosureChevron open={!collapsed} reveal={!collapsed} className="text-muted-foreground" />
          </CollapsibleTrigger>
          {Actions && <Actions sessionId={sessionId} />}
          <span className="relative flex h-6 min-w-6 shrink-0 items-center justify-end">
            {/* 拖动时指针会越出这一行，不能再按悬停判断：一直是手柄。 */}
            {collapsed && <span data-reveal-conceal data-slot="aside-card-summary" className={cn("text-muted-foreground tabular-nums", isDragging && "invisible")}><Summary sessionId={sessionId} /></span>}
            <button
              ref={setActivatorNodeRef}
              type="button"
              aria-label={`拖动排序：${title}`}
              data-reveal={!isDragging || undefined}
              // 往右探出图标自身的留白，圆点与摘要的右缘对齐。
              className="text-muted-foreground hover:text-foreground focus-visible:ring-ring/50 absolute top-0 -right-2 flex size-6 cursor-grab items-center justify-center rounded-sm outline-none focus-visible:ring-2 active:cursor-grabbing"
              {...attributes}
              {...listeners}
            >
              <GripVerticalIcon className="size-3.5" aria-hidden="true" />
            </button>
          </span>
        </div>
        <CollapsibleContent className="pt-2">
          <Body sessionId={sessionId} />
        </CollapsibleContent>
      </Collapsible>
    </section>
  );
}
