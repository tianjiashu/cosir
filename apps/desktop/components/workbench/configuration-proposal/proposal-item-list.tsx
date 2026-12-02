import { Checkbox } from "@/components/ui/checkbox";
import { effectivePayload, missingSecrets } from "@/lib/configuration-proposal/proposal-card-state";
import { documentLineCounts, itemActionLabel, itemKindBeforeTarget, itemTypeLabel, scopeLabel, slotsOf, type ConfigurationProposal, type ProposalItem } from "@/lib/configuration-proposal/proposal-display";
import { selectProposalItem, setItemChecked, type ProposalDraft } from "@/lib/configuration-proposal/proposal-draft-store";
import { cn } from "@/lib/utils";

/** 清单里没有条目引用的密钥槽（判断不出归谁）单独列一项，右栏只放这些槽。 */
export const LOOSE_SECRETS_ID = "__secrets__";

type Mark = { tone: "need" | "edited"; label: string } | null;

/**
 * 工作台左栏：条目清单。每个条目一个复选框（默认全选，只记取消的）、动作 · 作用域 · 增删行数的小字，与状态点：待填（这一项要的密钥
 * 还没填，信息蓝 = 要你操作）、已改（你改过这一项）。点行选中，右栏显示它的表单。`readOnly` 时（应用中）复选框不可改。
 */
export function ProposalItemList({ sessionId, toolCallId, proposal, draft, selectedId, looseSecrets, readOnly }: {
  sessionId: number;
  toolCallId: string;
  proposal: ConfigurationProposal;
  draft: ProposalDraft;
  selectedId: string;
  looseSecrets: boolean;
  readOnly: boolean;
}) {
  const missing = new Set(missingSecrets(proposal, draft).map((slot) => slot.id));
  const markOf = (item: ProposalItem): Mark => {
    const unchecked = draft.unchecked.includes(item.id);
    if (!unchecked && slotsOf(item, proposal.secrets).some((slot) => missing.has(slot.id))) return { tone: "need", label: "待填" };
    return item.id in draft.payloads ? { tone: "edited", label: "已改" } : null;
  };
  return (
    <ul aria-label="提议的条目" className="flex min-w-0 flex-col gap-0.5 p-2">
      {proposal.items.map((item) => {
        const unchecked = draft.unchecked.includes(item.id);
        const counts = documentLineCounts(item, effectivePayload(item, draft));
        const sub = [itemActionLabel(item), scopeLabel(item.scope), counts ? `+${counts.added} −${counts.removed}` : null, unchecked ? "不应用" : null].filter(Boolean).join(" · ");
        return (
          <ListRow key={item.id} selected={selectedId === item.id} onSelect={() => selectProposalItem(sessionId, toolCallId, item.id)}
            title={<>{itemKindBeforeTarget(item) && `${itemKindBeforeTarget(item)} · `}<code className="font-mono">{item.target}</code></>} sub={sub} mark={markOf(item)} dimmed={unchecked}
            check={<Checkbox aria-label={`应用 ${itemTypeLabel(item)} ${item.target}`} checked={!unchecked} disabled={readOnly}
              onChange={(event) => setItemChecked(sessionId, toolCallId, item.id, event.target.checked)} />} />
        );
      })}
      {looseSecrets && (
        <ListRow selected={selectedId === LOOSE_SECRETS_ID} onSelect={() => selectProposalItem(sessionId, toolCallId, LOOSE_SECRETS_ID)}
          title="密钥" sub="只保存在这台电脑上" mark={missing.size > 0 ? { tone: "need", label: "待填" } : null} dimmed={false} check={null} />
      )}
    </ul>
  );
}

function ListRow({ selected, onSelect, title, sub, mark, dimmed, check }: {
  selected: boolean;
  onSelect: () => void;
  title: React.ReactNode;
  sub: string;
  mark: Mark;
  dimmed: boolean;
  check: React.ReactNode;
}) {
  return (
    <li data-slot="proposal-list-item" data-selected={selected || undefined}
      className={cn("flex min-w-0 items-start gap-2 rounded-md px-2 py-1.5", selected ? "bg-muted" : "hover:bg-muted/50")}>
      <span className="flex size-5 shrink-0 items-center justify-center">{check}</span>
      <button type="button" aria-current={selected || undefined} onClick={onSelect} className={cn("focus-ring min-w-0 flex-1 rounded-sm text-left", dimmed && "opacity-55")}>
        <span className="text-foreground flex min-w-0 items-center gap-1.5 text-2sm">
          <span className="min-w-0 truncate">{title}</span>
          {mark && (
            <>
              <span aria-hidden="true" className={cn("size-1.5 shrink-0 rounded-full", mark.tone === "need" ? "bg-info" : "bg-muted-foreground")} />
              <span className="sr-only">{mark.label}</span>
            </>
          )}
        </span>
        <span className="text-muted-foreground block truncate text-xs">{sub}</span>
      </button>
    </li>
  );
}
