import { SlidersHorizontalIcon } from "lucide-react";
import { useEffect, useId, useRef } from "react";

import { AwaitingFooter, AwaitingFrame, AwaitingHeader } from "@/components/conversation/tools/awaiting/awaiting-frame";
import { useAttachmentWorkspaceId } from "@/components/conversation/thread/attachment-context";
import { useMCPServerTests } from "@/components/configuration/mcp/use-mcp-server-tests";
import { ThinkingLabel } from "@/components/conversation/turn/thinking-label";
import { Button } from "@/components/ui/button";
import { COMPOSER_LAUNCH_BLOCKER_TEXT, type ComposerLaunch } from "@/lib/assistant/composer/composer-launch";
import { commandPending, proposalTarget, useCommandRequest } from "@/lib/assistant/command-request-store";
import type { TransportConfigurationOutcome, TransportToolCallPart } from "@/lib/assistant/contract";
import {
  applyBlocker, effectivePayload, neededSlots, proposalCardState, slotNeedsValue, type ProposalCardState,
} from "@/lib/configuration-proposal/proposal-card-state";
import { applyConfigurationProposal, dismissConfigurationProposal, finishConfigurationProposal } from "@/lib/configuration-proposal/proposal-commands";
import { readConfigurationProposal, type ConfigurationProposal, type ProposalItem } from "@/lib/configuration-proposal/proposal-display";
import { markLoginSkipped, useProposalDraft, type ProposalDraft } from "@/lib/configuration-proposal/proposal-draft-store";
import { useProposalLaunch } from "@/lib/configuration-proposal/proposal-session-mirror";
import { MCPServerTestController, type ServerTestState } from "@/lib/mcp/server-test-controller";
import { useWorkbenchActions } from "@/lib/workbench/workbench-context";
import { ItemOutcomeStatus, PendingItemStatus, ProposalItemRow, SecretItemRow } from "./proposal-item-row";
import { mcpConfigOf, ProposalLoginStep } from "./proposal-login-step";
import { AppliedProposal, ProposalTrace } from "./proposal-outcome";
import { SecretSlotField } from "./secret-slot";

type Props = { part: TransportToolCallPart; sessionId: number; interactive: boolean; inherited: boolean };

/** 读屏播报：卡片形态变化时经 `aria-live` 读一句（设计 3.7）。 */
const ANNOUNCEMENTS: Record<ProposalCardState["kind"], string> = {
  inherited: "",
  pending: "Cosir 提议修改配置，等你决定",
  applying: "正在应用配置",
  needs_login: "配置已写入，还需要登录授权",
  applied: "配置已应用",
  trace: "",
};

/**
 * 对话里的配置提议卡（`propose_configuration`，展示数据 `configuration-proposal`），画在回复下方的产物区。
 *
 * 形态只由后端事实推出（`proposalCardState`：part 的 `configurationOutcome`、是否继承，加上命令在途的暂态），不按按钮或条目内容猜：
 * 待应用、应用中、差一步（待登录）是同一张等用户卡（信息蓝，`AwaitingFrame`）；已应用收成一行普通卡；放弃、被取代、还原与继承
 * 只留一行痕迹。提议不挡对话：用户可以先追问，卡片照常可用（不是 HITL 挂起）。
 *
 * 编辑态（勾选、改过的条目、密钥）在 `proposal-draft-store`，与工作台「配置变更」标签共用；命令在 `proposal-commands`。
 */
export function ConfigurationProposalCard({ part, sessionId, interactive, inherited }: Props) {
  const proposal = readConfigurationProposal(part.displayData);
  if (!proposal) return null;
  return <ProposalCardBody proposal={proposal} part={part} sessionId={sessionId} interactive={interactive} inherited={inherited} />;
}

/** 应用或完成命令在途：没有结局时看「应用」，待登录时看「完成」；结局到了以后在途槽位不再算数。 */
export function useProposalInFlight(sessionId: number, toolCallId: string, outcome: TransportConfigurationOutcome | undefined): boolean {
  const applyRequest = useCommandRequest(sessionId, proposalTarget("apply", toolCallId));
  const finishRequest = useCommandRequest(sessionId, proposalTarget("finish", toolCallId));
  if (!outcome) return commandPending(applyRequest);
  return outcome.state === "needs_login" && commandPending(finishRequest);
}

function ProposalCardBody({ proposal, part, sessionId, interactive, inherited }: Props & { proposal: ConfigurationProposal }) {
  const toolCallId = part.toolCallId;
  const outcome = part.configurationOutcome;
  const state = proposalCardState({ outcome, inherited, inFlight: useProposalInFlight(sessionId, toolCallId, outcome) });
  // 只有挂在会话页（有工作区）的时间线可操作；只读阅读器看不到工作区，卡片只展示。
  const workspaceId = useAttachmentWorkspaceId();
  const canAct = interactive && workspaceId !== undefined;
  const traceOutcome = outcome?.items.length ? outcome : undefined;

  return (
    <div data-slot="configuration-proposal-card" data-state={state.kind} data-proposal-call-id={toolCallId} className="min-w-0">
      <span className="sr-only" aria-live="polite">{state.kind === "applied" && state.problems > 0 ? `配置已应用，${state.problems} 项未成功` : ANNOUNCEMENTS[state.kind]}</span>
      {state.kind === "inherited" ? (
        <ProposalTrace proposal={proposal} outcome={traceOutcome} label="来自来源会话" sessionId={sessionId} toolCallId={toolCallId} />
      ) : state.kind === "trace" ? (
        <ProposalTrace proposal={proposal} outcome={traceOutcome} label={state.label} sessionId={sessionId} toolCallId={toolCallId} />
      ) : state.kind === "applied" ? (
        <AppliedProposal proposal={proposal} outcome={outcome!} sessionId={sessionId} toolCallId={toolCallId} interactive={canAct} />
      ) : (
        <PendingProposal proposal={proposal} state={state.kind} outcome={outcome} sessionId={sessionId} toolCallId={toolCallId}
          workspaceId={workspaceId ?? null} interactive={canAct} />
      )}
    </div>
  );
}

/** MCP 条目在待登录时用哪个作用域的测试控制器、哪个键（与配置页的服务行相同）。 */
function loginTarget(item: ProposalItem, draft: ProposalDraft) {
  const config = item.type === "mcp_server" ? mcpConfigOf(effectivePayload(item, draft)) : null;
  return config ? { config, key: MCPServerTestController.serverKey(config.name) } : null;
}

/**
 * 待应用、应用中、差一步：同一张等用户卡。条目右侧的状态随形态换：待应用时是增删行数，应用中是进度，差一步时是逐项结局，
 * 待登录的条目下面就地展开「登录授权 / 跳过」。待登录的条目都授权或跳过后自动调 `finish`（后端重算结局并发出应用消息）；
 * 自动完成失败时底栏留一个「完成」重试。
 */
function PendingProposal({ proposal, state, outcome, sessionId, toolCallId, workspaceId, interactive }: {
  proposal: ConfigurationProposal;
  state: "pending" | "applying" | "needs_login";
  outcome: TransportConfigurationOutcome | undefined;
  sessionId: number;
  toolCallId: string;
  workspaceId: number | null;
  interactive: boolean;
}) {
  const draft = useProposalDraft(sessionId, toolCallId);
  const launch = useProposalLaunch(sessionId, workspaceId ?? 0);
  const workbench = useWorkbenchActions();
  const reasonId = useId();
  const systemTests = useMCPServerTests(null);
  const workspaceTests = useMCPServerTests(workspaceId);
  const dismissRequest = useCommandRequest(sessionId, proposalTarget("dismiss", toolCallId));
  const dismissing = commandPending(dismissRequest);

  const testsFor = (item: ProposalItem) => (item.scope === "workspace" ? workspaceTests : systemTests);
  const testStateOf = (item: ProposalItem): ServerTestState | undefined => {
    const target = loginTarget(item, draft);
    return target ? testsFor(item).states[target.key] : undefined;
  };
  const loginItems = state === "needs_login" && outcome
    ? proposal.items.filter((item) => outcome.items.some((entry) => entry.id === item.id && entry.verification === "needs_login"))
    : [];
  const loginResolved = loginItems.every((item) => {
    const test = testStateOf(item);
    return draft.skipped.includes(item.id) || (test?.phase === "done" && test.result.success);
  });

  const launchSelection = launch.selection;
  const finish = () => {
    if (launchSelection) void finishConfigurationProposal(sessionId, toolCallId, { modelConfigId: launchSelection.modelConfigId, reasoningEffort: launchSelection.reasoningEffort });
  };
  // 每次「全部了结」只自动完成一次：失败（原因写进草稿）后不循环重试，由底栏的「完成」手动重试。
  const autoFinished = useRef(false);
  useEffect(() => {
    if (!interactive || state !== "needs_login" || loginItems.length === 0 || !loginResolved || autoFinished.current || !launchSelection) return;
    autoFinished.current = true;
    void finishConfigurationProposal(sessionId, toolCallId, { modelConfigId: launchSelection.modelConfigId, reasoningEffort: launchSelection.reasoningEffort });
  }, [interactive, state, loginItems.length, loginResolved, launchSelection, sessionId, toolCallId]);

  const blocker = applyBlocker(proposal, draft) ?? launchBlocker(launch);
  const apply = () => {
    if (blocker !== null || !launchSelection || state !== "pending") return;
    void applyConfigurationProposal(sessionId, toolCallId, proposal, { modelConfigId: launchSelection.modelConfigId, reasoningEffort: launchSelection.reasoningEffort });
  };
  const someUnchecked = draft.unchecked.length > 0;
  const slots = state === "pending" ? neededSlots(proposal, draft) : [];

  const statusOf = (item: ProposalItem) => {
    const unchecked = draft.unchecked.includes(item.id);
    if (outcome) {
      const entry = outcome.items.find((candidate) => candidate.id === item.id);
      if (state === "applying" && entry?.verification === "needs_login") return <ThinkingLabel active>正在完成…</ThinkingLabel>;
      return <ItemOutcomeStatus outcome={entry} />;
    }
    if (state === "applying") return unchecked ? <span className="text-muted-foreground">不应用</span> : <ThinkingLabel active>正在应用…</ThinkingLabel>;
    return <PendingItemStatus item={item} unchecked={unchecked} edited={item.id in draft.payloads} />;
  };

  return (
    <AwaitingFrame title={proposal.title}>
      <AwaitingHeader icon={<SlidersHorizontalIcon className="size-3.5" aria-hidden="true" />} eyebrow="Cosir 提议修改配置" title={proposal.title} />
      <ul className="divide-border/60 divide-y py-1">
        {proposal.items.map((item) => {
          const target = loginItems.includes(item) ? loginTarget(item, draft) : null;
          return (
            <ProposalItemRow key={item.id} item={item} status={statusOf(item)} dimmed={!outcome && draft.unchecked.includes(item.id)}>
              {loginItems.includes(item) && interactive && (
                <ProposalLoginStep
                  name={item.target}
                  testState={testStateOf(item)}
                  skipped={draft.skipped.includes(item.id)}
                  disabled={target === null}
                  onAuthorize={() => target && void testsFor(item).controller.authorize(target.key, target.config)}
                  onCancel={() => target && testsFor(item).controller.cancel(target.key)}
                  onSkip={() => markLoginSkipped(sessionId, toolCallId, item.id)}
                />
              )}
            </ProposalItemRow>
          );
        })}
        {state !== "needs_login" && proposal.secrets.map((slot) => (
          <SecretItemRow key={slot.id} slot={slot} status={state === "applying" ? <ThinkingLabel active>正在保存…</ThinkingLabel>
            : !slotNeedsValue(slot, draft) ? <span className="text-muted-foreground">使用已有的值</span>
              : draft.secrets[slot.id]?.trim() ? <span className="text-muted-foreground">已填写</span>
                : <span className="text-info">待填写</span>} />
        ))}
      </ul>
      {interactive && slots.length > 0 && (
        <div className="border-border/60 flex flex-col gap-4 border-t px-4 py-3">
          {slots.map((slot) => <SecretSlotField key={slot.id} sessionId={sessionId} toolCallId={toolCallId} slot={slot} onSubmit={apply} />)}
        </div>
      )}
      {draft.problem && <p role="alert" className="text-destructive border-border/60 border-t px-4 py-2 text-xs">{draft.problem}</p>}
      {interactive && (
        <AwaitingFooter>
          {state === "pending" ? (
            <>
              {workbench && (
                <Button type="button" variant="ghost" size="sm" onClick={() => workbench.openConfigurationProposal({ sessionId, toolCallId, title: `配置变更 · ${proposal.title}` })}>
                  在工作台中审阅
                </Button>
              )}
              <span id={reasonId} className="text-muted-foreground min-w-0 flex-1 truncate text-right text-xs">{blocker}</span>
              <Button type="button" variant="ghost" size="sm" disabled={dismissing} aria-busy={dismissing} onClick={() => void dismissConfigurationProposal(sessionId, toolCallId)}>
                不用了
              </Button>
              <Button type="button" size="sm" disabled={blocker !== null || dismissing} aria-describedby={blocker ? reasonId : undefined} onClick={apply}>
                {someUnchecked ? "应用所选并验证" : "应用并验证"}
              </Button>
            </>
          ) : state === "applying" ? (
            <span className="text-muted-foreground flex-1 text-xs">正在应用…</span>
          ) : (
            <>
              <span className="text-muted-foreground min-w-0 flex-1 text-xs">已写入 · 还差一步</span>
              {loginResolved && draft.problem && <Button type="button" size="sm" disabled={!launchSelection} onClick={finish}>完成</Button>}
            </>
          )}
        </AwaitingFooter>
      )}
    </AwaitingFrame>
  );
}

function launchBlocker(launch: ComposerLaunch): string | null {
  return launch.blocker === null ? null : COMPOSER_LAUNCH_BLOCKER_TEXT[launch.blocker];
}
