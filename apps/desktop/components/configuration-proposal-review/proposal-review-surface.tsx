import { SlidersHorizontalIcon } from "lucide-react";
import { useId } from "react";

import { useProposalInFlight } from "@/components/conversation/tools/configuration-proposal/proposal-card";
import { AppliedProposal, OutcomeItemList, ProposalTrace } from "@/components/conversation/tools/configuration-proposal/proposal-outcome";
import { SecretSlotField } from "@/components/conversation/tools/configuration-proposal/secret-slot";
import { Button } from "@/components/ui/button";
import { EmptyState, LoadingState } from "@/components/ui/state-panel";
import { COMPOSER_LAUNCH_BLOCKER_TEXT } from "@/lib/assistant/composer/composer-launch";
import { commandPending, proposalTarget, useCommandRequest } from "@/lib/assistant/command-request-store";
import { applyBlocker, checkedItems, missingSecrets, neededSlots, proposalCardState } from "@/lib/configuration-proposal/proposal-card-state";
import { applyConfigurationProposal, dismissConfigurationProposal } from "@/lib/configuration-proposal/proposal-commands";
import { readConfigurationProposal, slotsOf, type ConfigurationProposal } from "@/lib/configuration-proposal/proposal-display";
import { useProposalDraft } from "@/lib/configuration-proposal/proposal-draft-store";
import { useProposalLaunch, useProposalMirrorStore, useProposalPart } from "@/lib/configuration-proposal/proposal-session-mirror";
import type { TransportToolCallPart } from "@/lib/assistant/contract";
import { ProposalItemEditor } from "./proposal-item-editor";
import { LOOSE_SECRETS_ID, ProposalItemList } from "./proposal-item-list";

/**
 * 「配置变更」：一次配置提议（`propose_configuration`）的深度审阅，停靠区里按调用一个标签。左栏条目清单（勾选、状态点），
 * 右栏选中条目的表单（配置页同一份字段，草稿模式），底栏「已选 n / m 项」「不用了」「应用所选并验证」。编辑态与对话卡共用
 * （`proposal-draft-store`），命令与卡片同一套，所以关掉标签不丢编辑；提议有了结局后变成结局视图，与卡片同源。待登录的授权
 * 在对话卡里完成（那里有授权的就地操作与自动完成）。
 *
 * 提议内容读会话镜像（`proposal-session-mirror`）：镜像只覆盖会话页已加载的历史窗口，提议不在窗口里时这里没有内容。
 * `workspaceId` 是提议所属会话的工作区（工作区级条目的连接测试、发起配置的回落链用它）。
 */
export function ProposalReviewSurface({ sessionId, workspaceId, toolCallId }: { sessionId: number; workspaceId: number; toolCallId: string }) {
  const mirrored = useProposalMirrorStore((state) => (state.sessions[sessionId] ?? null) !== null);
  const part = useProposalPart(sessionId, toolCallId);
  const proposal = part ? readConfigurationProposal(part.displayData) : null;
  if (!part || !proposal) return <ProposalNotLoaded loading={!mirrored} />;
  return <ReviewBody workspaceId={workspaceId} sessionId={sessionId} part={part} proposal={proposal} />;
}

/** 停靠区只在对话页显示，会话页一定挂着：没有镜像只会是快照还没到，有镜像却找不到是提议在更早的、还没加载的历史里。 */
function ProposalNotLoaded({ loading }: { loading: boolean }) {
  if (loading) return <LoadingState label="正在载入配置提议…" className="h-full" />;
  return (
    <div className="flex h-full items-center justify-center p-6">
      <EmptyState icon={<SlidersHorizontalIcon />} title="这次提议不在已载入的历史里" description="在对话中向上翻到它，这里就会显示条目与表单。" />
    </div>
  );
}

/** 标签标题：「配置变更 · 提议标题」；还没有镜像时只写「配置变更」。 */
export function useProposalReviewTitle(sessionId: number, toolCallId: string): string {
  const part = useProposalPart(sessionId, toolCallId);
  const proposal = part ? readConfigurationProposal(part.displayData) : null;
  return proposal ? `配置变更 · ${proposal.title}` : "配置变更";
}

function ReviewBody({ workspaceId, sessionId, part, proposal }: { workspaceId: number; sessionId: number; part: TransportToolCallPart; proposal: ConfigurationProposal }) {
  const toolCallId = part.toolCallId;
  const outcome = part.configurationOutcome;
  const state = proposalCardState({ outcome, inherited: false, inFlight: useProposalInFlight(sessionId, toolCallId, outcome) });
  const draft = useProposalDraft(sessionId, toolCallId);
  const launch = useProposalLaunch(sessionId, workspaceId);
  const dismissing = commandPending(useCommandRequest(sessionId, proposalTarget("dismiss", toolCallId)));
  const reasonId = useId();

  const header = (
    <header className="flex shrink-0 items-center gap-2 border-b px-4 py-3">
      <SlidersHorizontalIcon className="text-info size-4 shrink-0" aria-hidden="true" />
      <div className="min-w-0">
        <h2 className="truncate text-sm font-medium">{proposal.title}</h2>
        <p className="text-muted-foreground truncate text-xs">Cosir 提议修改配置 · 勾选要应用的条目，可逐项修改</p>
      </div>
    </header>
  );

  if (state.kind !== "pending" && state.kind !== "applying") {
    return (
      <section aria-label={`配置变更 · ${proposal.title}`} className="bg-background flex h-full min-h-0 flex-col">
        {header}
        <div className="min-h-0 flex-1 overflow-y-auto p-4">
          {state.kind === "applied" ? (
            <AppliedProposal proposal={proposal} outcome={outcome!} sessionId={sessionId} toolCallId={toolCallId} interactive />
          ) : state.kind === "needs_login" ? (
            <div className="flex flex-col gap-3">
              <p className="text-2sm">已写入，还差一步：回到对话里的提议卡完成登录授权或跳过。</p>
              <div className="bg-surface overflow-hidden rounded-lg"><OutcomeItemList proposal={proposal} outcome={outcome} /></div>
            </div>
          ) : state.kind === "trace" ? (
            <ProposalTrace proposal={proposal} outcome={outcome?.items.length ? outcome : undefined} label={state.label} sessionId={sessionId} toolCallId={toolCallId} />
          ) : null}
        </div>
      </section>
    );
  }

  const readOnly = state.kind === "applying";
  const looseSlots = proposal.secrets.filter((slot) => !proposal.items.some((item) => slotsOf(item, [slot]).length > 0));
  const selectedId = draft.selectedItemId ?? proposal.items[0].id;
  const selected = proposal.items.find((item) => item.id === selectedId);
  const checked = checkedItems(proposal, draft).length;
  const missing = missingSecrets(proposal, draft).length;
  const blocker = applyBlocker(proposal, draft) ?? (launch.blocker === null ? null : COMPOSER_LAUNCH_BLOCKER_TEXT[launch.blocker]);
  const apply = () => {
    if (blocker !== null || !launch.selection) return;
    void applyConfigurationProposal(sessionId, toolCallId, proposal, { modelConfigId: launch.selection.modelConfigId, reasoningEffort: launch.selection.reasoningEffort });
  };

  return (
    <section aria-label={`配置变更 · ${proposal.title}`} className="bg-background @container flex h-full min-h-0 flex-col">
      {header}
      <div className="grid min-h-0 flex-1 grid-rows-[auto_minmax(0,1fr)] @xl:grid-cols-[15rem_minmax(0,1fr)] @xl:grid-rows-1">
        <nav aria-label="条目" className="border-border/60 max-h-48 overflow-y-auto border-b @xl:max-h-none @xl:border-r @xl:border-b-0">
          <ProposalItemList sessionId={sessionId} toolCallId={toolCallId} proposal={proposal} draft={draft} selectedId={selected ? selectedId : LOOSE_SECRETS_ID}
            looseSecrets={looseSlots.length > 0} readOnly={readOnly} />
        </nav>
        <div className="min-h-0 overflow-y-auto p-4">
          {selected ? (
            <ProposalItemEditor sessionId={sessionId} toolCallId={toolCallId} proposal={proposal} item={selected} draft={draft} workspaceId={workspaceId} readOnly={readOnly} />
          ) : (
            <div className="flex flex-col gap-4">
              <h3 className="text-sm font-medium">密钥</h3>
              {looseSlots.filter((slot) => neededSlots(proposal, draft).includes(slot)).map((slot) => (
                <SecretSlotField key={slot.id} sessionId={sessionId} toolCallId={toolCallId} slot={slot} disabled={readOnly} />
              ))}
            </div>
          )}
        </div>
      </div>
      {draft.problem && <p role="alert" className="text-destructive border-t px-4 py-2 text-xs">{draft.problem}</p>}
      <footer className="flex shrink-0 items-center gap-2 border-t px-4 py-2.5">
        <span id={reasonId} aria-live="polite" className="text-muted-foreground min-w-0 flex-1 truncate text-xs">
          {readOnly ? "正在应用…" : [`已选 ${checked} / ${proposal.items.length} 项`, missing ? `还需要填写 ${missing} 个密钥` : null, blocker && !missing ? blocker : null].filter(Boolean).join(" · ")}
        </span>
        {!readOnly && (
          <>
            <Button type="button" variant="ghost" size="sm" disabled={dismissing} onClick={() => void dismissConfigurationProposal(sessionId, toolCallId)}>不用了</Button>
            <Button type="button" size="sm" disabled={blocker !== null || dismissing} aria-describedby={reasonId} onClick={apply}>应用所选并验证</Button>
          </>
        )}
      </footer>
    </section>
  );
}
