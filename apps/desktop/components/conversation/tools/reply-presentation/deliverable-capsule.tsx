import { ArrowUpRightIcon, MoreHorizontalIcon } from "lucide-react";
import { DropdownMenu } from "radix-ui";

import { FileEntryMenuItems } from "@/components/files/file-entry-menu-items";
import type { LinkOpener } from "@/components/links/use-open-link";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { MiddleTruncate } from "@/components/ui/middle-truncate";
import { useReferenceBridge } from "@/components/workspace-references/reference-bridge";
import type { TransportDeliverable } from "@/lib/assistant/contract";
import { MENU_CONTENT_CLASS } from "@/components/ui/menu-tokens";
import { CAPSULE_HEIGHT } from "@/lib/assistant/turn/deliverable-layout";
import { contextTargetRef } from "@/lib/context-menu/context-targets";
import { FileEntryActions } from "@/lib/files/file-entry-actions";
import { formatByteSize } from "@/lib/format/byte-size";
import type { LinkTarget } from "@/lib/links/resolve-link";
import { cn } from "@/lib/utils";
import { DeliverableBadge, describeDeliverable } from "@/components/deliverables/deliverable-label";
import { unavailableReason, useDeliverableFile } from "@/components/deliverables/use-deliverable-file";

/** 高度取 `CAPSULE_HEIGHT`（与估高同一个数），不写在类名里。 */
const CAPSULE_CLASS = "bg-card relative inline-flex min-w-0 max-w-full items-center rounded-lg border shadow-xs hover:bg-muted has-[:focus-visible]:bg-muted";
/** 已不存在、无法访问：虚线边框、没有投影与底色，悬停也不变灰（不可点）。 */
const UNAVAILABLE_CLASS = "border-dashed bg-transparent shadow-none hover:bg-transparent";
const FOCUS_CLASS = "outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset";

/**
 * 一枚交付物胶囊：容器里并列主按钮（角标、名称、大小）与次按钮（出口菜单），不嵌套按钮。
 * 工作区内的文件现读信息：大小随文件变化更新；文件被删、无法访问时虚线边框、名称划线、不可点（不用警示色，
 * 文件被移走是正常事）。目录、网址与工作区外的条目沿用交付时的记录。
 * 主按钮的去向只来自打开器（`resolveDeliverable`）；打不开的条目（浏览器开发模式下的工作区外文件）不可点。
 * 次按钮是文件条目菜单（`FileEntryActions`：添加到对话、复制路径、打开方式、在文件管理器中显示），给文件与目录，
 * 工作区外的也给；网址与打不开的条目没有。次按钮悬停、取得焦点或菜单开着时出现，叠在大小那一格上，胶囊宽度不变；
 * Tab 先到主按钮再到次按钮。能打开的胶囊把目标登记给对话右键菜单（`context-targets`），右键与「更多」是同一份条目菜单。
 */
export function DeliverableCapsule({ deliverable, links }: { deliverable: TransportDeliverable; links: LinkOpener }) {
  // 大小先取交付时的记录，现读到了再换（`useDeliverableFile`）。
  const recorded = describeDeliverable(deliverable);
  const { name, path, badge } = recorded;
  const file = useDeliverableFile(deliverable);
  const reason = unavailableReason(file);
  const unavailable = reason !== null;
  // 大小一格：打不开写原因，其余读取故障写「—」。
  const meta = reason ?? (file.problem ? "—" : file.info ? formatByteSize(file.info.size) : recorded.meta);
  const target = unavailable ? null : links.resolveDeliverable(deliverable);
  // 文件与目录有条目菜单；网址、读不了的条目、当前界面打不开的条目（浏览器开发模式下的工作区外文件）没有。
  const menu = target !== null && deliverable.type !== "url";
  return (
    <div ref={target ? contextTargetRef({ kind: "link", target, directory: deliverable.type === "directory" }) : undefined}
      data-slot="deliverable-capsule" data-reveal-scope data-unavailable={unavailable || undefined} style={{ height: CAPSULE_HEIGHT }} className={cn(CAPSULE_CLASS, unavailable && UNAVAILABLE_CLASS)}>
      <Tooltip>
        <TooltipTrigger
          render={
            <button
              type="button"
              // 打不开时用 aria-disabled 而不是 disabled：仍能用 Tab 聚焦、读到提示条里的路径与原因，点击无效。
              aria-disabled={!target || undefined}
              aria-label={`${target ? (links.describe(target) ?? "打开") : "无法打开"} · ${name}`}
              onClick={() => target && links.open(target)}
              className={cn("flex h-full min-w-0 items-center gap-2 rounded-[inherit] [corner-shape:inherit] pr-3 pl-2 text-left aria-disabled:cursor-default", FOCUS_CLASS)}
            />
          }
        >
          <DeliverableBadge>{badge}</DeliverableBadge>
          <MiddleTruncate text={name} className={cn("max-w-[260px] text-sm", unavailable && "text-muted-foreground line-through")} />
          <span data-reveal-conceal={menu || undefined} className="text-muted-foreground inline-flex min-w-7 shrink-0 items-center gap-0.5 text-xs tabular-nums">
            {meta}
            {deliverable.type === "url" && <ArrowUpRightIcon className="size-3" aria-hidden="true" />}
          </span>
        </TooltipTrigger>
        <TooltipContent side="bottom" className="max-w-96">
          <span className="flex flex-col gap-0.5 text-left">
            {deliverable.caption && <span>{deliverable.caption}</span>}
            <span className={cn(deliverable.caption && "opacity-70")}>{path}</span>
          </span>
        </TooltipContent>
      </Tooltip>
      {menu && (
        <DropdownMenu.Root>
          <DropdownMenu.Trigger asChild>
            <button
              type="button"
              aria-label={`更多操作 ${name}`}
              title="更多操作"
              data-reveal
              className={cn("text-muted-foreground hover:text-foreground hover:bg-foreground/8 data-[state=open]:bg-foreground/8 absolute right-1 grid size-7 place-items-center rounded-md", FOCUS_CLASS)}
            >
              <MoreHorizontalIcon className="size-3.5" />
            </button>
          </DropdownMenu.Trigger>
          <DropdownMenu.Portal>
            <DropdownMenu.Content align="end" sideOffset={4} className={cn(MENU_CONTENT_CLASS, "min-w-40")}>
              <DeliverableEntryItems deliverable={deliverable} target={target} links={links} />
            </DropdownMenu.Content>
          </DropdownMenu.Portal>
        </DropdownMenu.Root>
      )}
    </div>
  );
}

/**
 * 「更多」菜单的内容：同对话里文件链接的条目菜单（`FileEntryActions`）。菜单打开时才挂载、才算；「在文件浏览器中打开」
 * 只给工作区内与工作区外的文件和目录（本机网页的主操作是内置浏览器，这一项打开它在工作区里的位置）。
 */
function DeliverableEntryItems({ deliverable, target, links }: { deliverable: TransportDeliverable; target: LinkTarget; links: LinkOpener }) {
  const bridge = useReferenceBridge();
  const browsable = target.kind === "page" ? target.workspace : target.kind === "workspace" || target.kind === "local-path" ? target : null;
  const actions = FileEntryActions.forTarget(target, bridge?.fileScope ?? null, {
    bridge,
    directory: deliverable.type === "directory",
    openInFileBrowser: browsable ? () => links.open(browsable) : undefined,
    source: "deliverable",
  });
  return actions ? <FileEntryMenuItems actions={actions} parts={DropdownMenu} /> : null;
}
