import { AlertTriangleIcon, CheckIcon, SlidersHorizontalIcon } from "lucide-react";

import { SURFACE_CARD_CLASS } from "@/components/conversation/turn/turn-tokens";
import { Button } from "@/components/ui/button";
import { DisclosureChevron } from "@/components/ui/disclosure-chevron";
import { prefillSessionComposer } from "@/lib/assistant/composer/composer-prefill";
import type { TransportConfigurationOutcome } from "@/lib/assistant/contract";
import { callKey, useDisclosure } from "@/lib/assistant/turn/disclosure-store";
import { ASK_COSIR_PROMPTS } from "@/lib/configuration/ask-cosir";
import { isProblem, itemOutcomeLabel, outcomeSummary } from "@/lib/configuration-proposal/proposal-card-state";
import type { ConfigurationProposal } from "@/lib/configuration-proposal/proposal-display";
import { frontendLog } from "@/lib/logging/frontend-log";
import { cn } from "@/lib/utils";
import { ItemOutcomeStatus, ProposalItemRow } from "./proposal-item-row";

/** 结局里的逐项清单：每个条目一行，状态读后端给的逐项结局，没进结局的（取消勾选）写「未应用」。 */
export function OutcomeItemList({ proposal, outcome }: { proposal: ConfigurationProposal; outcome: TransportConfigurationOutcome | undefined }) {
  return (
    <ul className="divide-border/60 divide-y">
      {proposal.items.map((item) => {
        const result = outcome?.items.find((entry) => entry.id === item.id);
        return <ProposalItemRow key={item.id} item={item} status={outcome ? <ItemOutcomeStatus outcome={result} /> : undefined} />;
      })}
    </ul>
  );
}

/**
 * 已应用：收成一行普通卡（不再用信息蓝，不需要你再做什么），「✓ 已应用 · 标题 · 2 项 · 已验证」，有失败或过期时用警示色计数
 * 并默认展开逐项结局。操作：让 Cosir 修复 / 重新提议（把预填消息放进输入框，不发送）、展开。没有一键还原：要撤回由用户在
 * 配置页改，或让 Cosir 再提一次反向的修改。对话卡与工作台结局视图共用。
 */
export function AppliedProposal({ proposal, outcome, sessionId, toolCallId, interactive }: {
  proposal: ConfigurationProposal;
  outcome: TransportConfigurationOutcome;
  sessionId: number;
  toolCallId: string;
  interactive: boolean;
}) {
  const problems = outcome.items.filter(isProblem);
  const [open, setOpen] = useDisclosure(sessionId, callKey(toolCallId), problems.length > 0);
  const targetOf = (id: string) => proposal.items.find((item) => item.id === id)?.target ?? id;
  const failed = problems.filter((item) => item.result !== "stale");
  const stale = problems.filter((item) => item.result === "stale");

  const prefill = (text: string, action: string) => {
    void frontendLog("INFO", "configuration_proposal_followup", "把提议的后续请求放进输入框", { data: { sessionId, toolCallId, action } });
    void prefillSessionComposer(sessionId, text);
  };

  return (
    <section data-slot="configuration-proposal-applied" aria-label={`已应用：${proposal.title}`} className={cn(SURFACE_CARD_CLASS, "max-w-flow-card min-w-0 overflow-hidden text-2sm")}>
      <div className="flex min-w-0 items-center gap-2 px-3 py-2">
        {problems.length > 0
          ? <AlertTriangleIcon className="text-warning size-3.5 shrink-0" aria-hidden="true" />
          : <CheckIcon className="text-success size-3.5 shrink-0" aria-hidden="true" />}
        <span className="text-foreground min-w-0 truncate">已应用 · {proposal.title}</span>
        <span className="text-muted-foreground shrink-0 text-xs">· {outcomeSummary(outcome)}</span>
        {problems.length > 0 && <span className="text-warning shrink-0 text-xs">· {problems.length} 项未成功</span>}
        <span className="flex-1" aria-hidden="true" />
        {interactive && failed.length > 0 && (
          <Button type="button" variant="ghost" size="xs" onClick={() => prefill(ASK_COSIR_PROMPTS.fixProposal(proposal.title, failed.map((item) => `${targetOf(item.id)}：${itemOutcomeLabel(item).text}`)), "fix")}>
            让 Cosir 修复
          </Button>
        )}
        {interactive && stale.length > 0 && (
          <Button type="button" variant="ghost" size="xs" onClick={() => prefill(ASK_COSIR_PROMPTS.reproposeStale(proposal.title, stale.map((item) => targetOf(item.id))), "repropose")}>
            让 Cosir 重新提议
          </Button>
        )}
        <Button type="button" variant="ghost" size="xs" aria-expanded={open} onClick={() => setOpen(!open)}>
          {open ? "收起" : "展开"}<DisclosureChevron open={open} />
        </Button>
      </div>
      {open && (
        <div className="border-border/60 border-t">
          <OutcomeItemList proposal={proposal} outcome={outcome} />
          {stale.length > 0 && <p className="text-muted-foreground px-4 pb-2 text-xs">标「配置已变化」的项在提议之后被改过，没有写入。</p>}
        </div>
      )}
    </section>
  );
}

/**
 * 已放弃 / 被新提议取代 / 继承来的：一行灰字痕迹，可展开看提议了什么。
 */
export function ProposalTrace({ proposal, outcome, label, sessionId, toolCallId }: {
  proposal: ConfigurationProposal;
  outcome: TransportConfigurationOutcome | undefined;
  label: string;
  sessionId: number;
  toolCallId: string;
}) {
  const [open, setOpen] = useDisclosure(sessionId, callKey(toolCallId), false);
  return (
    <section data-slot="configuration-proposal-trace" aria-label={`${label}：${proposal.title}`} className="max-w-flow-card min-w-0 text-2sm">
      <button type="button" aria-expanded={open} onClick={() => setOpen(!open)}
        className="text-muted-foreground hover:text-foreground focus-ring flex min-w-0 items-center gap-1.5 rounded-sm">
        <SlidersHorizontalIcon className="size-3.5 shrink-0" aria-hidden="true" />
        <span className="min-w-0 truncate">{label} · {proposal.title}</span>
        <DisclosureChevron open={open} />
      </button>
      {open && <div className={cn(SURFACE_CARD_CLASS, "mt-1.5 overflow-hidden")}><OutcomeItemList proposal={proposal} outcome={outcome} /></div>}
    </section>
  );
}
