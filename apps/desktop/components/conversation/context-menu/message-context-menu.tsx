import type { ReactElement, ReactNode } from "react";

import { ObjectContextMenu } from "@/components/object-actions/object-context-menu";

/**
 * 一条消息的右键菜单：对象右键菜单面（`ObjectContextMenu`）的一个用法，按「命中的对象 → 选中的文字 → 整条消息 → 会话」
 * 分层。菜单挂在每条消息上而不是整个线程：消息作用域里的事实（回复正文、撤回、分叉）直接可用，输入框与排队条不在任何
 * 消息里，天然不弹。
 *
 * - `children` 是消息根元素（`MessagePrimitive.Root`），作为触发区；
 * - `messageItems` / `sessionItems` 由各类消息给出（`message-menu-items`、`session-menu-items`）；会话层自带前面的分隔线，
 *   不适用时整层渲染为空（只读线程、没有分叉入口）。
 */
export function MessageContextMenu({ children, messageItems, sessionItems }: {
  children: ReactElement;
  messageItems: ReactNode;
  sessionItems?: ReactNode;
}) {
  return (
    <ObjectContextMenu
      surface="message"
      linkSource="message"
      describe={(root) => ({ role: root.dataset.role, messageId: root.dataset.messageId })}
      items={<>{messageItems}{sessionItems}</>}
    >
      {children}
    </ObjectContextMenu>
  );
}
