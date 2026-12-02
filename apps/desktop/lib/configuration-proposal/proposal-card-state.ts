import type { TransportConfigurationItemOutcome, TransportConfigurationOutcome } from "@/lib/assistant/contract";
import { slotsOf, type ConfigurationProposal, type ProposalItem, type SecretSlot } from "./proposal-display";
import type { ProposalDraft } from "./proposal-draft-store";

/**
 * 提议卡此刻的形态，卡片与工作台结局视图共用。全部由后端事实（`configurationOutcome`、是否继承）加上命令进行中的暂态推出，
 * 不从条目内容或按钮状态猜测：
 *
 * - `pending`：没有结局，等用户决定（等用户卡，信息蓝）；
 * - `applying`：应用或完成命令在途（同一张卡，条目右侧换成进度）；后端不持久化这个状态；
 * - `needs_login`：已写入，有条目等登录授权；
 * - `applied`：收成一行普通卡，失败或过期的条目单独计数；
 * - `trace`：放弃、被取代，只留一行痕迹；`inherited`：分叉继承来的，不是这个会话提的，只读。
 */
export type ProposalCardState =
  | { kind: "inherited" }
  | { kind: "pending" }
  | { kind: "applying" }
  | { kind: "needs_login" }
  | { kind: "applied"; problems: number }
  | { kind: "trace"; label: string };

const TRACE_LABELS = {
  dismissed: "已放弃",
  superseded: "已被新的提议取代",
} as const;

export function proposalCardState({ outcome, inherited, inFlight }: {
  outcome: TransportConfigurationOutcome | undefined;
  inherited: boolean;
  /** 应用或完成命令正在发送（command-request-store 的槽位，未出错）。 */
  inFlight: boolean;
}): ProposalCardState {
  if (inherited) return { kind: "inherited" };
  if (!outcome) return inFlight ? { kind: "applying" } : { kind: "pending" };
  if (outcome.state === "needs_login") return inFlight ? { kind: "applying" } : { kind: "needs_login" };
  if (outcome.state === "applied") return { kind: "applied", problems: outcome.items.filter(isProblem).length };
  return { kind: "trace", label: TRACE_LABELS[outcome.state] };
}

/** 失败（写入失败或验证失败）与过期都要用户看一眼；跳过的、待登录的不算问题。 */
export function isProblem(item: TransportConfigurationItemOutcome): boolean {
  return item.result === "failed" || item.result === "stale" || item.verification === "failed";
}

/** 条目的当前 payload：用户改过的优先，否则是 Agent 给的原值。 */
export function effectivePayload(item: ProposalItem, draft: ProposalDraft): Record<string, unknown> {
  return draft.payloads[item.id] ?? item.payload;
}

export function checkedItems(proposal: ConfigurationProposal, draft: ProposalDraft): ProposalItem[] {
  return proposal.items.filter((item) => !draft.unchecked.includes(item.id));
}

/** 这次应用需要的密钥槽：勾选的条目引用到的，加上没有任何条目引用、无从判断的槽。 */
export function neededSlots(proposal: ConfigurationProposal, draft: ProposalDraft): SecretSlot[] {
  const referenced = new Set<string>();
  const used = new Set<string>();
  for (const item of proposal.items) {
    const slots = slotsOf(item, proposal.secrets).map((slot) => slot.id);
    slots.forEach((id) => referenced.add(id));
    if (!draft.unchecked.includes(item.id)) slots.forEach((id) => used.add(id));
  }
  return proposal.secrets.filter((slot) => used.has(slot.id) || !referenced.has(slot.id));
}

/** 这个槽此刻要不要用户填值：没有已有值，或选了替换。 */
export function slotNeedsValue(slot: SecretSlot, draft: ProposalDraft): boolean {
  return !slot.configured || draft.replacing.includes(slot.id);
}

export function missingSecrets(proposal: ConfigurationProposal, draft: ProposalDraft): SecretSlot[] {
  return neededSlots(proposal, draft).filter((slot) => slotNeedsValue(slot, draft) && !draft.secrets[slot.id]?.trim());
}

/** 主按钮为什么不能点（文案即底栏说明）；能点时为 null。 */
export function applyBlocker(proposal: ConfigurationProposal, draft: ProposalDraft): string | null {
  if (checkedItems(proposal, draft).length === 0) return "至少选一项";
  const missing = missingSecrets(proposal, draft);
  return missing.length ? `还需要填写：${missing.map((slot) => slot.label).join("、")}` : null;
}

export type ApplyRequestItems = {
  items: { id: string; payload: Record<string, unknown> | null }[];
  secrets: Record<string, string>;
};

/** `apply` 的请求体（不含发起配置）：只含勾选的条目，没改的 payload 为 null；只带这次需要且用户填了的密钥。 */
export function applyRequestItems(proposal: ConfigurationProposal, draft: ProposalDraft): ApplyRequestItems {
  const secrets: Record<string, string> = {};
  for (const slot of neededSlots(proposal, draft)) {
    const value = draft.secrets[slot.id];
    if (slotNeedsValue(slot, draft) && value?.trim()) secrets[slot.id] = value;
  }
  return {
    items: checkedItems(proposal, draft).map((item) => ({ id: item.id, payload: draft.payloads[item.id] ?? null })),
    secrets,
  };
}

/** 结局里一项的显示：状态文字与语气（成功色、警示色只用在结局上）。 */
export function itemOutcomeLabel(item: TransportConfigurationItemOutcome): { text: string; tone: "success" | "warning" | "destructive" | "muted" } {
  if (item.result === "skipped") return { text: "已跳过", tone: "muted" };
  if (item.result === "stale") return { text: "配置已变化", tone: "warning" };
  if (item.result === "failed") return { text: item.message ?? "写入失败", tone: "destructive" };
  if (item.verification === "failed") return { text: item.message ?? "验证失败", tone: "destructive" };
  if (item.verification === "needs_login") return { text: "需要登录授权", tone: "warning" };
  if (item.verification === "verified") return { text: item.message ?? "已验证", tone: "success" };
  return { text: item.message ?? (item.result === "applied_edited" ? "已按你的修改应用" : "已应用"), tone: "success" };
}

/** 收起后的一行摘要：写入了几项，全部验证通过时说「已验证」，只有一项时直接用它的说明（如「已连接 · 26 个工具」）。 */
export function outcomeSummary(outcome: TransportConfigurationOutcome): string {
  const written = outcome.items.filter((item) => item.result === "applied" || item.result === "applied_edited");
  const parts = [`${written.length} 项`];
  const verified = written.filter((item) => item.verification === "verified");
  if (written.length === 1 && verified.length === 1 && verified[0].message) parts.push(verified[0].message);
  else if (verified.length > 0 && verified.length === written.length) parts.push("已验证");
  return parts.join(" · ");
}
