import { useEffect, useState, type KeyboardEvent } from "react";
import {
  closestCenter,
  DndContext,
  KeyboardSensor,
  PointerSensor,
  useSensor,
  useSensors,
  type Announcements,
  type DragEndEvent,
} from "@dnd-kit/core";
import { restrictToParentElement, restrictToVerticalAxis } from "@dnd-kit/modifiers";
import { arrayMove, SortableContext, sortableKeyboardCoordinates, verticalListSortingStrategy } from "@dnd-kit/sortable";

import type { ElementSize } from "@/hooks/use-element-size";
import { frontendLog } from "@/lib/logging/frontend-log";
import { CONVERSATION_ASIDE_WIDTH, conversationAsidePlacement } from "@/lib/conversation-aside/placement";
import { useConversationAsideStore, type AsideCardId } from "@/lib/conversation-aside/conversation-aside-store";
import { cn } from "@/lib/utils";

import { CONVERSATION_ASIDE_CARDS } from "./aside-card-registry";
import { AsideCard } from "./aside-card";

const MODIFIERS = [restrictToVerticalAxis, restrictToParentElement];
const title = (id: unknown) => CONVERSATION_ASIDE_CARDS[id as AsideCardId].title;
const ANNOUNCEMENTS: Announcements = {
  onDragStart: ({ active }) => `已拿起「${title(active.id)}」`,
  onDragOver: ({ active, over }) => over ? `「${title(active.id)}」移到「${title(over.id)}」的位置` : undefined,
  onDragEnd: ({ active, over }) => over ? `已放下「${title(active.id)}」` : `已放下「${title(active.id)}」，位置不变`,
  onDragCancel: ({ active }) => `已取消拖动「${title(active.id)}」`,
};

/** 浮层最高占对话视口的这个比例，不盖住底部的输入框。 */
const FLOATING_MAX_HEIGHT_RATIO = 0.6;

/**
 * 会话侧栏：当前会话的状态摘要卡片栈。它是对话区上的附注，不是窗格：AppLayout 经
 * `ConversationAsideContext` 把它交给线程，叠在对话视口右上角、与视口各自滚动（见 `conversation-aside.tsx`），
 * 所以滚动条在对话区最外侧，底部终端也不必给它让宽度。
 *
 * 对话一开始侧栏就在，不等卡片有内容：内容到得晚（上下文占用要等第一步完成），等它再出现，正在读的文字会被推走、重新
 * 折行。「开始」不另判：还没有消息的新会话页是另一种版面，不挂对话附注；发出第一条消息的那一帧换成对话版面，侧栏随之
 * 挂载。「上下文」卡因此总在，侧栏不会是空的。
 *
 * 摆放按对话视口宽度决定（`conversationAsidePlacement`）：`docked` 时内容列在右侧让出它的宽度，`floating` 盖在
 * 内容上、不占宽度。固定时默认显示；浮层会盖住对话，只在用户点开（或定位条目）时出现，从不自动弹出，
 * 所以这个组件在对话页常驻，靠它量出的摆放决定显示哪一种，也把摆放告诉页头开关。
 * 浮层是非模态的：点对话区不会关闭它（侧栏里是要盯着看的进度）；焦点在侧栏内时按 Esc 关闭，
 * 拖动中按 Esc 是 dnd-kit 的取消拖动，不关闭侧栏；关闭后焦点交还页头按钮由调用方负责（见 `useConversationAside`）。
 * 高度按视口封顶，卡片多了在侧栏内部滚动。卡片顺序与折叠是全局偏好（`useConversationAsideStore`）。
 */
export function ConversationAsidePanel({ sessionId, viewport, onClose }: { sessionId: number; viewport: ElementSize; onClose: () => void }) {
  const placement = conversationAsidePlacement(viewport.width);
  const floating = placement === "floating";
  const visible = useConversationAsideStore((state) => (floating ? state.floatOpen : state.open));
  const setPlacement = useConversationAsideStore((state) => state.setPlacement);
  const order = useConversationAsideStore((state) => state.order);
  const setOrder = useConversationAsideStore((state) => state.setOrder);
  const [dragging, setDragging] = useState(false);
  const sensors = useSensors(
    useSensor(PointerSensor, { activationConstraint: { distance: 4 } }),
    useSensor(KeyboardSensor, { coordinateGetter: sortableKeyboardCoordinates }),
  );

  useEffect(() => setPlacement(placement), [placement, setPlacement]);
  useEffect(() => () => setPlacement(null), [setPlacement]);

  const onDragEnd = ({ active, over }: DragEndEvent) => {
    setDragging(false);
    if (!over || active.id === over.id) return;
    const next = arrayMove(order, order.indexOf(active.id as AsideCardId), order.indexOf(over.id as AsideCardId));
    setOrder(next);
    void frontendLog("INFO", "conversation_aside_card_reordered", "会话侧栏卡片顺序已调整", { data: { sessionId, order: next } });
  };
  const onKeyDown = (event: KeyboardEvent) => {
    if (event.key !== "Escape" || !floating || dragging) return;
    event.stopPropagation();
    onClose();
  };

  if (!visible) return null;
  return (
    <aside
      aria-label="会话侧栏"
      data-conversation-aside={placement}
      style={{
        width: CONVERSATION_ASIDE_WIDTH,
        maxHeight: floating ? viewport.height * FLOATING_MAX_HEIGHT_RATIO : viewport.height,
      }}
      onKeyDown={onKeyDown}
      className={cn(
        "flex min-h-0 flex-col overflow-y-auto",
        floating
          ? "panel-card bg-background mt-2 mr-2 px-2"
          : "pr-2",
      )}
    >
      <DndContext
        sensors={sensors}
        collisionDetection={closestCenter}
        modifiers={MODIFIERS}
        accessibility={{ announcements: ANNOUNCEMENTS, screenReaderInstructions: { draggable: "按空格拿起，方向键移动，再按空格放下，Esc 取消。" } }}
        onDragStart={() => setDragging(true)}
        onDragCancel={() => setDragging(false)}
        onDragEnd={onDragEnd}
      >
        <SortableContext items={order} strategy={verticalListSortingStrategy}>
          {order.map((id) => <AsideCard key={id} id={id} sessionId={sessionId} />)}
        </SortableContext>
      </DndContext>
    </aside>
  );
}
