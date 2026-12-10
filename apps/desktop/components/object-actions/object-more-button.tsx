import { MoreHorizontalIcon } from "lucide-react";
import { DropdownMenu } from "radix-ui";

import type { LinkSource } from "@/components/links/use-open-link";
import { MENU_CONTENT_CLASS } from "@/components/ui/menu-tokens";
import type { ObjectOpen } from "@/lib/object-actions/object-actions";
import type { ObjectTarget } from "@/lib/object-actions/object-targets";
import { cn } from "@/lib/utils";
import { ObjectMenuItems } from "./object-menu-items";
import { useObjectActions } from "./use-object-actions";

const FOCUS_CLASS = "outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset";

/**
 * 卡片上悬停才出现的「⋯」：点开是这个对象的下拉菜单，内容与右键菜单的对象层同一份（`ObjectMenuItems`）。
 * 按钮标 `data-reveal`，显隐由外层 `data-reveal-scope` 统一决定（`globals.css`），菜单开着时保持显示；位置由调用方的
 * `className` 给（如叠在胶囊右侧）。菜单内容只在打开时挂载，列表里的每张卡不各订阅一份打开器与对话通道。
 *
 * `name` 写进无障碍名称（「更多操作 report.md」）；`linkSource` 是这张卡点击时用的打开器所在界面；`open` 是放在菜单最前的
 * 「打开」，卡片本身点击就打开时不给。
 */
export function ObjectMoreButton({ target, name, linkSource, source, open, className }: {
  target: ObjectTarget;
  name: string;
  linkSource: LinkSource;
  /** 日志里区分来源界面。 */
  source: string;
  open?: ObjectOpen;
  className?: string;
}) {
  return (
    <DropdownMenu.Root>
      <DropdownMenu.Trigger asChild>
        <button
          type="button"
          aria-label={`更多操作 ${name}`}
          title="更多操作"
          data-reveal
          className={cn("text-muted-foreground hover:text-foreground hover:bg-foreground/8 data-[state=open]:bg-foreground/8 grid size-7 place-items-center rounded-md", FOCUS_CLASS, className)}
        >
          <MoreHorizontalIcon className="size-3.5" />
        </button>
      </DropdownMenu.Trigger>
      <DropdownMenu.Portal>
        <DropdownMenu.Content align="end" sideOffset={4} className={cn(MENU_CONTENT_CLASS, "min-w-40 max-w-80")}>
          <MoreMenuItems target={target} linkSource={linkSource} source={source} open={open} />
        </DropdownMenu.Content>
      </DropdownMenu.Portal>
    </DropdownMenu.Root>
  );
}

function MoreMenuItems({ target, linkSource, source, open }: { target: ObjectTarget; linkSource: LinkSource; source: string; open?: ObjectOpen }) {
  const actions = useObjectActions(target, { linkSource, open, source });
  return <ObjectMenuItems actions={actions} parts={DropdownMenu} />;
}
