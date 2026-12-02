import type { ReactNode } from "react";

import { Badge } from "@/components/ui/badge";
import type { TransportConfigurationItemOutcome } from "@/lib/assistant/contract";
import { itemOutcomeLabel } from "@/lib/configuration-proposal/proposal-card-state";
import { documentLineCounts, itemActionLabel, itemKindBeforeTarget, scopeLabel, type ProposalItem, type SecretSlot } from "@/lib/configuration-proposal/proposal-display";
import { cn } from "@/lib/utils";

const TONE_CLASS = {
  success: "text-success",
  warning: "text-warning",
  destructive: "text-destructive",
  muted: "text-muted-foreground",
} as const;

/**
 * 提议清单的一行：动作徽标 · 类型 · 目标 · 作用域 · 右侧状态（对话卡、工作台结局视图共用）。状态由调用方给：待应用时是
 * 增删行数或「不应用」，应用中是进度，有结局后是逐项结局（`ItemOutcomeStatus`）。`children` 是这一行下面展开的一行
 * （待登录的授权操作、失败原因的补充）。
 */
export function ProposalItemRow({ item, status, dimmed = false, children }: {
  item: ProposalItem;
  status?: ReactNode;
  /** 用户取消勾选：这一项不会应用。 */
  dimmed?: boolean;
  children?: ReactNode;
}) {
  return (
    <li data-slot="proposal-item-row" data-item-id={item.id} className="flex min-w-0 flex-col gap-1.5 px-4 py-2">
      <ItemLine
        badge={itemActionLabel(item)}
        badgeTone={item.action === "delete" ? "destructive" : "neutral"}
        kind={itemKindBeforeTarget(item)}
        target={item.target}
        scope={scopeLabel(item.scope)}
        status={status}
        dimmed={dimmed}
      />
      {children}
    </li>
  );
}

/** 密钥槽在清单里也占一行（设计稿「新增 · 密钥 · GITHUB_TOKEN」），让人一眼看到这次要动哪些密钥。 */
export function SecretItemRow({ slot, status }: { slot: SecretSlot; status: ReactNode }) {
  return (
    <li data-slot="proposal-secret-row" className="flex min-w-0 flex-col px-4 py-2">
      <ItemLine badge={slot.configured ? "沿用" : "新增"} badgeTone="neutral" kind="密钥" target={slot.variable} scope="本机" status={status} />
    </li>
  );
}

function ItemLine({ badge, badgeTone, kind, target, scope, status, dimmed = false }: {
  badge: string;
  badgeTone: "neutral" | "destructive";
  kind: string | null;
  target: string;
  scope: string | null;
  status?: ReactNode;
  dimmed?: boolean;
}) {
  return (
    <div className={cn("flex min-w-0 items-center gap-2 text-2sm", dimmed && "opacity-55")}>
      <Badge size="sm" tone={badgeTone} className="shrink-0">{badge}</Badge>
      {kind && <span className="text-muted-foreground shrink-0 text-xs">{kind}</span>}
      <span className="text-foreground min-w-0 truncate font-mono text-xs" title={target}>{target}</span>
      {scope && <span className="text-muted-foreground shrink-0 text-xs">{scope}</span>}
      <span className="flex-1" aria-hidden="true" />
      {status && <span data-slot="proposal-item-status" className="flex shrink-0 items-center gap-1 text-xs">{status}</span>}
    </div>
  );
}

/** 待应用时的状态位：文档写增删行数，取消勾选的写「不应用」，其余不说话。 */
export function PendingItemStatus({ item, unchecked, edited }: { item: ProposalItem; unchecked: boolean; edited: boolean }) {
  if (unchecked) return <span className="text-muted-foreground">不应用</span>;
  const counts = documentLineCounts(item);
  return (
    <>
      {edited && <span className="text-muted-foreground">已改</span>}
      {counts && <span className="font-mono"><span className="text-success">+{counts.added}</span> <span className="text-destructive">−{counts.removed}</span></span>}
    </>
  );
}

/** 有结局后的逐项状态：成功色、警示色只用在这里（设计 3.7）。 */
export function ItemOutcomeStatus({ outcome }: { outcome: TransportConfigurationItemOutcome | undefined }) {
  if (!outcome) return <span className="text-muted-foreground">未应用</span>;
  const { text, tone } = itemOutcomeLabel(outcome);
  return <span className={cn("max-w-72 truncate", TONE_CLASS[tone])} title={text}>{text}</span>;
}
