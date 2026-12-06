import { useState } from "react";

import { DeliverableBadge, describeDeliverable } from "@/components/deliverables/deliverable-label";
import { unavailableReason, useDeliverableFile } from "@/components/deliverables/use-deliverable-file";
import { useOpenLink } from "@/components/links/use-open-link";
import { MiddleTruncate } from "@/components/ui/middle-truncate";
import type { TransportDeliverable } from "@/lib/assistant/contract";
import { useSessionOutputs } from "@/lib/outputs/outputs-store";
import { cn } from "@/lib/utils";

/** 默认列出的条数；更多的收进「显示更多」（对标的「输出内容」同样是五条）。 */
const VISIBLE_COUNT = 5;

/**
 * 「产出」卡（会话侧栏）：本会话做出来的全部东西——Agent 交付的，加上它在工作区里新建的文件。条目只读 snapshot 顶层
 * `outputs`（后端从完整历史投影、合并两个来源，按 key 去重、最近的在前），长对话里早期的产出也在。每行是角标加名称
 * （中间截断、不显示大小），点击与对话里点胶囊去同一个地方（`resolveDeliverable`）。文件现状与胶囊同一份
 * （`useDeliverableFile`，查询缓存共用，监听见 `useSessionOutputWatch`）：已不存在、无法访问的条目留在清单里（产出过
 * 就是事实），置灰、划线、写明原因、不可点，不让用户点了才发现。只有渲染出来的行才现读（默认五条）。有过产出才出现。
 */

export function useOutputsHasContent(sessionId: number | null): boolean {
  return useSessionOutputs(sessionId).length > 0;
}

/** 折叠时标题行右侧：条数。 */
export function OutputsSummary({ sessionId }: { sessionId: number }) {
  return <>{useSessionOutputs(sessionId).length}</>;
}

function OutputRow({ deliverable, sessionId }: { deliverable: TransportDeliverable; sessionId: number }) {
  const links = useOpenLink("tool", sessionId);
  const { name, path, badge } = describeDeliverable(deliverable);
  const reason = unavailableReason(useDeliverableFile(deliverable));
  const target = reason ? null : links.resolveDeliverable(deliverable);
  const title = deliverable.caption ? `${deliverable.caption}\n${path}` : path;
  return (
    <li>
      <button
        type="button"
        data-slot="aside-output"
        data-unavailable={reason ? "true" : undefined}
        // 打不开时用 aria-disabled 而不是 disabled：仍能聚焦、读到提示条里的原因与路径（与胶囊一致），点击无效。
        aria-disabled={!target || undefined}
        title={reason ? `${reason}\n${title}` : title}
        onClick={() => target && links.open(target)}
        className="hover:bg-muted focus-visible:ring-ring flex w-full min-w-0 items-center gap-2 rounded-md px-1.5 py-1 text-left text-sm outline-none focus-visible:ring-2 aria-disabled:cursor-default aria-disabled:hover:bg-transparent"
      >
        <DeliverableBadge>{badge}</DeliverableBadge>
        <MiddleTruncate text={name} className={cn("min-w-0 flex-1", reason && "text-muted-foreground line-through")} />
        {reason && <span className="text-muted-foreground shrink-0 text-xs">{reason}</span>}
      </button>
    </li>
  );
}

export function OutputsBody({ sessionId }: { sessionId: number }) {
  const entries = useSessionOutputs(sessionId);
  const [expanded, setExpanded] = useState(false);
  const visible = expanded ? entries : entries.slice(0, VISIBLE_COUNT);
  return (
    <>
      <ul className="flex flex-col gap-0.5">
        {visible.map((output) => <OutputRow key={output.key} deliverable={output} sessionId={sessionId} />)}
      </ul>
      {entries.length > VISIBLE_COUNT && (
        <button
          type="button"
          className="text-muted-foreground hover:text-foreground mt-1 rounded-sm px-1.5 py-1 text-xs outline-none"
          aria-expanded={expanded}
          onClick={() => setExpanded((value) => !value)}
        >
          {expanded ? "收起" : `显示更多（${entries.length - VISIBLE_COUNT}）`}
        </button>
      )}
    </>
  );
}
