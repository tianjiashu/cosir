import { createContext, useContext, useState, type KeyboardEvent, type MouseEvent, type ReactElement, type ReactNode } from "react";
import { ContextMenu } from "radix-ui";

import type { LinkSource } from "@/components/links/use-open-link";
import { isContextMenuKey, openContextMenuAt } from "@/components/ui/keyboard-context-menu";
import { MENU_CONTENT_CLASS, MENU_ITEM_CLASS } from "@/components/ui/menu-tokens";
import { formatKeys, shortcutLabel } from "@/lib/keyboard/shortcuts";
import { frontendLog } from "@/lib/logging/frontend-log";
import { notify } from "@/lib/notify";
import { ObjectActions } from "@/lib/object-actions/object-actions";
import { objectTargetAt, type ObjectTarget } from "@/lib/object-actions/object-targets";
import { activeSelection } from "@/lib/text-selection/active-selection";
import { cn } from "@/lib/utils";
import { MENU_SEPARATOR_CLASS, MenuItemHint, ObjectMenuItems } from "./object-menu-items";
import { useObjectActions } from "./use-object-actions";

/**
 * 一次右键命中了什么：内容面根元素、命中的对象（链接、文件、图片；没有动作的对象记为 null）、根元素里是否有选中的文字、
 * 这段选区不能添加到对话的原因（`activeSelection.unavailableReason`，能加为 null）。在打开那一刻定下，菜单开着期间
 * 不随选区变化。
 */
export type ObjectMenuHit = { root: HTMLElement; target: ObjectTarget | null; hasSelection: boolean; quoteUnavailable: string | null };

const ObjectMenuHitContext = createContext<ObjectMenuHit | null>(null);

/** 调用方的菜单层读这次右键的命中；只在 `ObjectContextMenu` 的菜单内容里可用。 */
export function useObjectMenuHit(): ObjectMenuHit {
  const hit = useContext(ObjectMenuHitContext);
  if (!hit) throw new Error("useObjectMenuHit 只能在 ObjectContextMenu 的菜单里使用");
  return hit;
}

/** 菜单项右侧的快捷键提示。 */
function MenuShortcut({ children }: { children: ReactNode }) {
  return <span className="text-muted-foreground ml-auto pl-6 text-xs">{children}</span>;
}

/**
 * 调用方层里的一条菜单项：统一外观；`onSelect` 后菜单自动关闭，动作结果由各自的提示反馈。`hint` 是项下方的一行说明
 * （后果、置灰的原因），标签与说明分开包，置灰时只淡化标签（见 `MENU_ITEM_CLASS`）。
 */
export function MenuItem({ children, hint, disabled, onSelect }: { children: ReactNode; hint?: ReactNode; disabled?: boolean; onSelect: () => void }) {
  return (
    <ContextMenu.Item className={cn(MENU_ITEM_CLASS, "flex flex-col items-stretch")} disabled={disabled} onSelect={onSelect}>
      <span>{children}</span>
      {hint && <MenuItemHint>{hint}</MenuItemHint>}
    </ContextMenu.Item>
  );
}

export function MenuSeparator() {
  return <ContextMenu.Separator className={MENU_SEPARATOR_CLASS} />;
}

/**
 * 内容面的右键菜单：包住一个内容面的根元素，按「命中的对象 → 选中的文字 → 调用方的层（消息、会话……）」分层，
 * 哪一层不适用就不出现，层间分隔；三层都没有内容时不开菜单。命中的对象由可点元素登记（`object-targets`），与点击打开的
 * 是同一个目标；对象这一层的项只来自 `ObjectActions`，各内容面不写菜单。
 *
 * - `children` 是内容面根元素，作为触发区；
 * - `items` 是调用方的层，不适用时渲染为空（自带前面的分隔线，如会话层）。菜单内容只在打开时挂载，各层的订阅
 *   （打开器、对话通道、分叉判断）不让内容面本身重渲染；
 * - `linkSource` 是对象层打开链接用的打开器（与这个内容面点击时同一个）；`surface` 只进日志，`describe` 给日志补根元素上的字段。
 *
 * 选区层：「复制」走浏览器对选区的复制（渲染后的格式一并带上）；「添加到对话」交给当前选区的归属者
 * （`activeSelection.addToConversation`，与浮条、⌘L 同一个动作），不能加时（没有可摘录的选区、输入框不接受）置灰并写出
 * 与浮条同一个原因。
 *
 * 渲染在 portal 里的弹层（tooltip、下拉菜单、灯箱）的 React 事件仍会冒泡到根元素上；DOM 上不在根元素里的右键一律不弹，
 * 免得在别的弹层上出现这个内容面的菜单。不弹时吞掉事件：Radix 只认 `defaultPrevented` 来跳过打开，放过事件就会弹空菜单。
 * 键盘用菜单键或 Shift+F10 在当前焦点处打开。
 */
export function ObjectContextMenu({ children, items, linkSource, surface, describe, currentFile }: {
  children: ReactElement;
  items?: ReactNode;
  linkSource: LinkSource;
  surface: string;
  /** 内容面就是对象所对应文件的阅读器（文件预览）：见 `ObjectActionContext.currentFile`。 */
  currentFile?: boolean;
  describe?: (root: HTMLElement) => Record<string, unknown>;
}) {
  const [hit, setHit] = useState<ObjectMenuHit | null>(null);
  const onContextMenu = (event: MouseEvent<HTMLElement>) => {
    const root = event.currentTarget;
    if (!(event.target instanceof Node) || !root.contains(event.target)) {
      event.preventDefault();
      return;
    }
    const selection = window.getSelection();
    const hasSelection = !!selection && !selection.isCollapsed && selection.rangeCount > 0
      && root.contains(selection.getRangeAt(0).commonAncestorContainer);
    const found = objectTargetAt(event.target);
    const target = found && ObjectActions.isActionable(found) ? found : null;
    if (!target && !hasSelection && !items) {
      event.preventDefault();
      return;
    }
    setHit({ root, target, hasSelection, quoteUnavailable: activeSelection.unavailableReason() });
    void frontendLog("DEBUG", "object_context_menu_opened", "打开对象右键菜单", {
      data: { surface, target: target?.kind === "link" ? target.target.kind : target?.kind ?? null, hasSelection, ...describe?.(root) },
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
        <ContextMenu.Content
          className={cn(MENU_CONTENT_CLASS, "min-w-48 max-w-80")}
          // 按下菜单不动页面选区：选区层的动作在松开时才执行，浏览器默认在按下那一刻就清掉选区，动作便落空。
          onMouseDown={(event) => event.preventDefault()}
          // Esc 只关这个菜单：Radix 在 document 捕获阶段收到 Esc 并关菜单，这里止住传播，挂在弹层里的内容面（灯箱、
          // 对话框等 base-ui 弹层在 document 冒泡阶段监听 Esc）就收不到这一下，要再按一次才关。非模态菜单不会替外层弹层
          // 挡住按键，所以在这一处统一做，各弹层不各自特判。
          onEscapeKeyDown={(event) => event.stopPropagation()}
          onCloseAutoFocus={(event) => {
            // 动作已把焦点交给别处（添加到对话进了输入框）时不抢回来。
            const focused = document.activeElement;
            if (focused !== document.body && !focused?.closest("[data-radix-menu-content]")) event.preventDefault();
          }}
        >
          {hit && (
            <ObjectMenuHitContext.Provider value={hit}>
              {hit.target && <ObjectLayer target={hit.target} linkSource={linkSource} surface={surface} currentFile={currentFile} followed={hit.hasSelection || !!items} />}
              {hit.hasSelection && (
                <SelectionLayer unavailable={hit.quoteUnavailable} followed={!!items} />
              )}
              {items}
            </ObjectMenuHitContext.Provider>
          )}
        </ContextMenu.Content>
      </ContextMenu.Portal>
    </ContextMenu.Root>
  );
}

/**
 * 对象层：动作来自 `ObjectActions`；本层为空时（没有工作区时的工作区路径）连同分隔线不出现。层间分隔线由前一层在
 * 后面还有层时（`followed`）画，菜单首尾不留分隔线。
 */
function ObjectLayer({ target, linkSource, surface, currentFile, followed }: {
  target: ObjectTarget; linkSource: LinkSource; surface: string; currentFile?: boolean; followed: boolean;
}) {
  const actions = useObjectActions(target, { linkSource, source: surface, currentFile });
  if (actions.empty) return null;
  return <><ObjectMenuItems actions={actions} parts={ContextMenu} />{followed && <MenuSeparator />}</>;
}

/** 菜单开着期间选区没了（回复还在生成、内容被替换）：说明原因，不让点击无声落空。 */
function reportLostSelection(action: string) {
  notify.error("选中的文字已经变了，请重新选择");
  void frontendLog("WARNING", "selection_lost_before_action", "菜单动作执行时选区已不在", { data: { action } });
}

/** 走浏览器对选区的复制，渲染后的格式一并带上。没有选区时 `execCommand` 照样报告成功，所以先看选区还在不在。 */
function copySelection() {
  if (window.getSelection()?.isCollapsed ?? true) reportLostSelection("copy");
  else document.execCommand("copy");
}

function SelectionLayer({ unavailable, followed }: { unavailable: string | null; followed: boolean }) {
  return (
    <>
      <MenuItem onSelect={copySelection}>
        <span className="flex items-center">复制<MenuShortcut>{formatKeys("mod+c")}</MenuShortcut></span>
      </MenuItem>
      <MenuItem disabled={unavailable !== null} hint={unavailable} onSelect={() => { if (!activeSelection.addToConversation()) reportLostSelection("add_to_conversation"); }}>
        <span className="flex items-center">添加到对话<MenuShortcut>{shortcutLabel("addToChat")}</MenuShortcut></span>
      </MenuItem>
      {followed && <MenuSeparator />}
    </>
  );
}
