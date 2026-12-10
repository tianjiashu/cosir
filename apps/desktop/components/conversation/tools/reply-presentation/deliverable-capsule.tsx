import { ArrowUpRightIcon } from "lucide-react";

import type { LinkOpener } from "@/components/links/use-open-link";
import { ObjectMoreButton } from "@/components/object-actions/object-more-button";
import { useObjectDrag } from "@/components/object-actions/use-object-drag";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { MiddleTruncate } from "@/components/ui/middle-truncate";
import type { TransportDeliverable } from "@/lib/assistant/contract";
import { CAPSULE_HEIGHT } from "@/lib/assistant/turn/deliverable-layout";
import { objectTargetRef, type ObjectTarget } from "@/lib/object-actions/object-targets";
import { formatByteSize } from "@/lib/format/byte-size";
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
 * 文件（工作区内外一样）现读信息：大小随文件变化更新；文件被删、无法访问时虚线边框、名称划线、不可点（不用警示色，
 * 文件被移走是正常事）。目录与网址沿用交付时的记录。
 * 主按钮的去向只来自打开器（`resolveDeliverable`）；打不开的条目（没有右侧面板的界面里的工作区外条目）不可点。
 * 次按钮是对象的「⋯」菜单（`ObjectMoreButton`：添加到对话、复制 ▸、另存为、打开方式 ▸、在文件管理器中显示），给文件与
 * 目录，工作区外的也给；网址与打不开的条目没有。次按钮悬停、取得焦点或菜单开着时出现，叠在大小那一格上，胶囊宽度不变；
 * Tab 先到主按钮再到次按钮。能打开的胶囊把对象登记给对话右键菜单（`object-targets`），右键与「⋯」是同一份对象动作；
 * 文件与目录的胶囊可拖到访达或其他应用（`useObjectDrag`）。
 */
export function DeliverableCapsule({ deliverable, links }: { deliverable: TransportDeliverable; links: LinkOpener }) {
  // 大小先取交付时的记录，现读到了再换（`useDeliverableFile`）。
  const recorded = describeDeliverable(deliverable);
  const { name, path, badge } = recorded;
  const file = useDeliverableFile(deliverable).state;
  const reason = unavailableReason(file);
  const unavailable = reason !== null;
  // 大小一格：打不开写原因，其余读取故障写「—」。
  const meta = reason ?? (file.problem ? "—" : file.info ? formatByteSize(file.info.size) : recorded.meta);
  const target = unavailable ? null : links.resolveDeliverable(deliverable);
  const object: ObjectTarget | null = target && { kind: "link", target, directory: deliverable.type === "directory" };
  // 文件与目录有「⋯」菜单并可拖出；网址、读不了的条目、当前界面打不开的条目（没有右侧面板时的工作区外条目）没有。
  const menu = object !== null && deliverable.type !== "url";
  const drag = useObjectDrag(menu ? object : null);
  return (
    <div ref={object ? objectTargetRef(object) : undefined} {...drag}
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
      {/* 打开器与卡片点击时同一类界面（`DeliverablesCard` 的 `useOpenLink("tool")`，Session 取自线程）。 */}
      {menu && <ObjectMoreButton target={object} name={name} linkSource="tool" source="deliverable" className="absolute right-1" />}
    </div>
  );
}
