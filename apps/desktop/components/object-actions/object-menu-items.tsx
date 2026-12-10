import { ChevronRightIcon } from "lucide-react";
import { Fragment, type ComponentType, type ReactNode } from "react";

import { MENU_CONTENT_CLASS, MENU_ITEM_CLASS, MENU_ITEM_HINT_ATTRIBUTE, MENU_ITEM_HINT_CLASS } from "@/components/ui/menu-tokens";
import { ObjectAction, ObjectSubmenu } from "@/lib/object-actions/object-action";
import type { ObjectActions } from "@/lib/object-actions/object-actions";
import { cn } from "@/lib/utils";

/**
 * 渲染菜单项要用的 Radix 部件。右键菜单与下拉菜单的部件同形，调用方传 `ContextMenu` 或 `DropdownMenu`
 * 命名空间本身即可（`parts={ContextMenu}`）。
 */
export type MenuParts = {
  Item: ComponentType<{ className?: string; disabled?: boolean; onSelect?: (event: Event) => void; children?: ReactNode }>;
  Sub: ComponentType<{ children?: ReactNode }>;
  SubTrigger: ComponentType<{ className?: string; children?: ReactNode }>;
  SubContent: ComponentType<{ className?: string; sideOffset?: number; children?: ReactNode }>;
  Portal: ComponentType<{ children?: ReactNode }>;
  Separator: ComponentType<{ className?: string }>;
};

const SUB_TRIGGER_CLASS = cn(MENU_ITEM_CLASS, "flex items-center gap-2 data-[state=open]:bg-muted");
export const MENU_SEPARATOR_CLASS = "my-1 h-px bg-border";

/**
 * 一个对象的菜单项（`ObjectActions`）：按分组渲染，组间画分隔线；右键菜单与「⋯」下拉菜单同一份。只渲染这一组，
 * 外层的菜单根、触发器与底板由调用方给（目录树在后面接「忽略」，对象右键菜单在后面接选区层与调用方的层）。
 */
export function ObjectMenuItems({ actions, parts }: { actions: ObjectActions; parts: MenuParts }) {
  const { Separator } = parts;
  return actions.groups.map((group, index) => (
    <Fragment key={index}>
      {index > 0 && <Separator className={MENU_SEPARATOR_CLASS} />}
      {group.map((entry) => entry instanceof ObjectSubmenu
        ? <ActionSubmenu key={entry.id} submenu={entry} parts={parts} />
        : entry instanceof ObjectAction && <ActionItem key={entry.id} action={entry} parts={parts} />)}
    </Fragment>
  ));
}

/** 后果较大或不可用的项下方的一行说明（分叉的后果、置灰的原因）；置灰时不随项变淡（见 `MENU_ITEM_CLASS`）。 */
export function MenuItemHint({ children }: { children: ReactNode }) {
  return <span {...{ [MENU_ITEM_HINT_ATTRIBUTE]: "" }} className={MENU_ITEM_HINT_CLASS}>{children}</span>;
}

/** 一项动作；置灰时在下方写出原因。带原因时标签包一层，置灰只淡化标签（见 `MENU_ITEM_CLASS`）。 */
function ActionItem({ action, parts: { Item } }: { action: ObjectAction; parts: MenuParts }) {
  return (
    <Item className={cn(MENU_ITEM_CLASS, action.hint && "flex flex-col items-stretch")} disabled={action.disabled} onSelect={action.run}>
      {action.hint ? <span>{action.label}</span> : action.label}
      {action.hint && <MenuItemHint>{action.hint}</MenuItemHint>}
    </Item>
  );
}

function ActionSubmenu({ submenu, parts }: { submenu: ObjectSubmenu; parts: MenuParts }) {
  const { Sub, SubTrigger, SubContent, Portal } = parts;
  return (
    <Sub>
      <SubTrigger className={SUB_TRIGGER_CLASS}>
        <span className="flex-1">{submenu.label}</span>
        <ChevronRightIcon aria-hidden="true" className="text-muted-foreground size-3.5 shrink-0" />
      </SubTrigger>
      <Portal>
        <SubContent sideOffset={4} className={cn(MENU_CONTENT_CLASS, "min-w-36")}>
          {submenu.actions.map((action) => <ActionItem key={action.id} action={action} parts={parts} />)}
        </SubContent>
      </Portal>
    </Sub>
  );
}
