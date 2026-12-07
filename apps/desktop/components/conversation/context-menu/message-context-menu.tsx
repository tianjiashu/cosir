import { createContext, useContext, useState, type KeyboardEvent, type MouseEvent, type ReactElement, type ReactNode } from "react";
import { ContextMenu } from "radix-ui";

import { MENU_CONTENT_CLASS, MENU_ITEM_CLASS } from "@/components/ui/menu-tokens";
import { isContextMenuKey, openContextMenuAt } from "@/components/ui/keyboard-context-menu";
import { contextTargetAt, type ContextTarget } from "@/lib/context-menu/context-targets";
import { formatKeys } from "@/lib/keyboard/shortcuts";
import { frontendLog } from "@/lib/logging/frontend-log";
import { cn } from "@/lib/utils";
import { TargetMenuItems } from "./target-menu-items";

/** 一次右键命中了什么：消息根元素、命中的对象（链接、文件、图片）、这条消息里是否有选中的文字。 */
export type MenuHit = { root: HTMLElement; target: ContextTarget | null; hasSelection: boolean };

const MenuHitContext = createContext<MenuHit | null>(null);

/** 菜单项读这次右键的命中；只在 `MessageContextMenu` 的菜单内容里可用。 */
export function useMenuHit(): MenuHit {
  const hit = useContext(MenuHitContext);
  if (!hit) throw new Error("useMenuHit 只能在 MessageContextMenu 的菜单里使用");
  return hit;
}

export const MENU_SUB_CONTENT_CLASS = cn(MENU_CONTENT_CLASS, "min-w-36");

/** 菜单项右侧的快捷键提示。 */
export function MenuShortcut({ children }: { children: ReactNode }) {
  return <span className="text-muted-foreground ml-auto pl-6 text-xs">{children}</span>;
}

/** 后果较大或不可用的项下方的一行说明（分叉的后果、置灰的原因）。 */
export function MenuItemHint({ children }: { children: ReactNode }) {
  return <span className="text-muted-foreground block text-xs">{children}</span>;
}

/** 一条菜单项：统一外观；`onSelect` 后菜单自动关闭，动作结果由各自的提示反馈。 */
export function MenuItem({ children, disabled, onSelect }: { children: ReactNode; disabled?: boolean; onSelect: () => void }) {
  return (
    <ContextMenu.Item className={cn(MENU_ITEM_CLASS, "flex flex-col items-stretch")} disabled={disabled} onSelect={onSelect}>
      {children}
    </ContextMenu.Item>
  );
}

export function MenuSeparator() {
  return <ContextMenu.Separator className="bg-border my-1 h-px" />;
}

/**
 * 一条消息的右键菜单：按「命中的对象 → 选中的文字 → 整条消息 → 会话」分层，哪一层不适用就不出现，层间分隔。
 * 菜单挂在每条消息上而不是整个线程：消息作用域里的事实（回复正文、撤回、分叉）直接可用，输入框与排队条不在任何消息里，
 * 天然不弹。命中的对象由可点元素登记（`context-targets`），与点击打开的是同一个目标。
 *
 * - `children` 是消息根元素（`MessagePrimitive.Root`），作为触发区；
 * - `messageItems` / `sessionItems` 由各类消息给出；会话层自带前面的分隔线，不适用时整层渲染为空（只读线程、没有分叉入口）。
 *   菜单内容只在打开时挂载，各层的订阅不让消息本身重渲染。
 *
 * 渲染在 portal 里的弹层（tooltip、下拉菜单、灯箱）的 React 事件仍会冒泡到消息上；DOM 上不在消息里的右键一律不弹，
 * 免得在别的弹层上出现这条消息的菜单。键盘用菜单键或 Shift+F10 在当前焦点处打开（与文件树同一做法）。
 */
export function MessageContextMenu({ children, messageItems, sessionItems }: {
  children: ReactElement;
  messageItems: ReactNode;
  sessionItems?: ReactNode;
}) {
  const [hit, setHit] = useState<MenuHit | null>(null);
  const onContextMenu = (event: MouseEvent<HTMLElement>) => {
    const root = event.currentTarget;
    if (!(event.target instanceof Node) || !root.contains(event.target)) {
      event.preventDefault();
      return;
    }
    const selection = window.getSelection();
    const hasSelection = !!selection && !selection.isCollapsed && selection.rangeCount > 0
      && root.contains(selection.getRangeAt(0).commonAncestorContainer);
    const target = contextTargetAt(event.target);
    setHit({ root, target, hasSelection });
    void frontendLog("DEBUG", "message_context_menu_opened", "打开消息右键菜单", {
      data: { role: root.dataset.role, messageId: root.dataset.messageId, target: target?.kind === "link" ? target.target.kind : target?.kind ?? null, hasSelection },
    });
  };
  const onKeyDown = (event: KeyboardEvent<HTMLElement>) => {
    if (!isContextMenuKey(event)) return;
    const focused = document.activeElement;
    openContextMenuAt(event, focused instanceof HTMLElement && event.currentTarget.contains(focused) ? focused : event.currentTarget);
  };
  return (
    <ContextMenu.Root modal={false}>
      <ContextMenu.Trigger asChild onContextMenu={onContextMenu} onKeyDown={onKeyDown}>
        {children}
      </ContextMenu.Trigger>
      <ContextMenu.Portal>
        <ContextMenu.Content className={cn(MENU_CONTENT_CLASS, "min-w-48 max-w-80")}>
          {hit && (
            <MenuHitContext.Provider value={hit}>
              <MessageMenuLayers messageItems={messageItems} sessionItems={sessionItems} />
            </MenuHitContext.Provider>
          )}
        </ContextMenu.Content>
      </ContextMenu.Portal>
    </ContextMenu.Root>
  );
}

function MessageMenuLayers({ messageItems, sessionItems }: { messageItems: ReactNode; sessionItems?: ReactNode }) {
  const { target, hasSelection } = useMenuHit();
  return (
    <>
      {target && <><TargetMenuItems target={target} /><MenuSeparator /></>}
      {hasSelection && (
        <>
          {/* 与系统复制快捷键同一条路径（浏览器对选区的复制），渲染后的格式一并带上。 */}
          <MenuItem onSelect={() => document.execCommand("copy")}>
            <span className="flex items-center">复制<MenuShortcut>{formatKeys("mod+c")}</MenuShortcut></span>
          </MenuItem>
          <MenuSeparator />
        </>
      )}
      {messageItems}
      {sessionItems}
    </>
  );
}
