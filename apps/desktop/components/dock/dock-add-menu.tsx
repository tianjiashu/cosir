import { PlusIcon } from "lucide-react";
import { DropdownMenu } from "radix-ui";
import { Fragment } from "react";

import { TitlebarAction } from "@/components/layout/titlebar-action";
import { MENU_CONTENT_CLASS, MENU_ITEM_CLASS } from "@/components/ui/menu-tokens";
import { shortcutLabel } from "@/lib/keyboard/shortcuts";
import { cn } from "@/lib/utils";
import { DOCK_CONTENT_CATALOG } from "./dock-content-catalog";

/**
 * 标签条旁的 `+`：列出能添加的内容（与空选择页同一份目录）。菜单经 Portal 挂在 `#root` 之外，所以在标题栏一行里
 * 也点得到，盖住网页区域时原生画面会先冻结再收起（`lib/browser/overlay-watch.ts`）。
 */
export function DockAddMenu({ sessionId }: { sessionId: number }) {
  return (
    <DropdownMenu.Root modal={false}>
      <DropdownMenu.Trigger asChild>
        <TitlebarAction icon={PlusIcon} tooltip="添加内容" aria-label="添加内容" />
      </DropdownMenu.Trigger>
      <DropdownMenu.Portal>
        {/* 关闭时不把焦点还给 `+`：选「浏览器」复用空白页时焦点要留在它的地址栏里。 */}
        <DropdownMenu.Content align="start" sideOffset={6} onCloseAutoFocus={(event) => event.preventDefault()} className={cn(MENU_CONTENT_CLASS, "text-popover-foreground min-w-60 rounded-[1rem] p-1.5")}>
          {DOCK_CONTENT_CATALOG.map((entry, index) => {
            const reason = entry.unavailable();
            const Icon = entry.icon;
            return (
              <Fragment key={entry.id}>
                {index > 0 && DOCK_CONTENT_CATALOG[index - 1].group !== entry.group && <DropdownMenu.Separator className="bg-border mx-2 my-1 h-px" />}
                <DropdownMenu.Item
                  className={cn(MENU_ITEM_CLASS, "flex h-8 items-center gap-3 rounded-lg px-2.5 data-[disabled]:opacity-50")}
                  disabled={reason !== null}
                  title={reason ?? undefined}
                  onSelect={() => entry.open(sessionId)}
                >
                  <Icon className="size-4 shrink-0" aria-hidden="true" />
                  <span className="flex-1">{entry.label}</span>
                  {entry.shortcut && <span aria-hidden="true" className="text-muted-foreground text-xs">{shortcutLabel(entry.shortcut)}</span>}
                </DropdownMenu.Item>
              </Fragment>
            );
          })}
        </DropdownMenu.Content>
      </DropdownMenu.Portal>
    </DropdownMenu.Root>
  );
}
