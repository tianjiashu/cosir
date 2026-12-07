import { ChevronRightIcon } from "lucide-react";
import type { ComponentType, ReactNode } from "react";

import { MENU_CONTENT_CLASS, MENU_ITEM_CLASS } from "@/components/ui/menu-tokens";
import type { FileEntryAction, FileEntryActions } from "@/lib/files/file-entry-actions";
import { cn } from "@/lib/utils";

/**
 * 渲染菜单项要用的 Radix 部件。右键菜单与下拉菜单的部件同形，调用方传 `ContextMenu` 或 `DropdownMenu`
 * 命名空间本身即可（`parts={ContextMenu}`）。
 */
type MenuParts = {
  Item: ComponentType<{ className?: string; disabled?: boolean; onSelect?: (event: Event) => void; children?: ReactNode }>;
  Sub: ComponentType<{ children?: ReactNode }>;
  SubTrigger: ComponentType<{ className?: string; children?: ReactNode }>;
  SubContent: ComponentType<{ className?: string; sideOffset?: number; children?: ReactNode }>;
  Portal: ComponentType<{ children?: ReactNode }>;
  Separator: ComponentType<{ className?: string }>;
};

const SUB_TRIGGER_CLASS = cn(MENU_ITEM_CLASS, "flex items-center gap-2 data-[state=open]:bg-muted");
const SEPARATOR_CLASS = "my-1 h-px bg-border";

/**
 * 一个文件条目的菜单项（`FileEntryActions`）：添加到对话 ─ 复制 ▸ · 打开方式 ▸ · 在 X 中显示。
 * 只渲染这一组，外层的菜单根、触发器与底板由调用方给（目录树在后面接「忽略」，对话菜单在前后接自己的分层）。
 * `separated` 为真时在这组前画分隔线（前面已有别的项时）。
 */
export function FileEntryMenuItems({ actions, parts, separated = false }: {
  actions: FileEntryActions;
  parts: MenuParts;
  separated?: boolean;
}) {
  const { Separator } = parts;
  return (
    <>
      {separated && <Separator className={SEPARATOR_CLASS} />}
      <ActionItem action={actions.add} parts={parts} />
      <Separator className={SEPARATOR_CLASS} />
      <ActionSubmenu label="复制" actions={actions.copies} parts={parts} />
      {actions.openWith.length > 0 && <ActionSubmenu label="打开方式" actions={actions.openWith} parts={parts} />}
      {actions.reveal && <ActionItem action={actions.reveal} parts={parts} />}
    </>
  );
}

function ActionItem({ action, parts: { Item } }: { action: FileEntryAction; parts: MenuParts }) {
  return (
    <Item className={MENU_ITEM_CLASS} disabled={action.disabled} onSelect={action.run}>
      {action.label}
    </Item>
  );
}

function ActionSubmenu({ label, actions, parts }: { label: string; actions: readonly FileEntryAction[]; parts: MenuParts }) {
  const { Sub, SubTrigger, SubContent, Portal } = parts;
  return (
    <Sub>
      <SubTrigger className={SUB_TRIGGER_CLASS}>
        <span className="flex-1">{label}</span>
        <ChevronRightIcon aria-hidden="true" className="text-muted-foreground size-3.5 shrink-0" />
      </SubTrigger>
      <Portal>
        <SubContent sideOffset={4} className={cn(MENU_CONTENT_CLASS, "min-w-36")}>
          {actions.map((action) => <ActionItem key={action.id} action={action} parts={parts} />)}
        </SubContent>
      </Portal>
    </Sub>
  );
}
