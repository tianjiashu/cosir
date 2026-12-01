import { useAuiState } from "@assistant-ui/react";
import { XIcon } from "lucide-react";
import { useState } from "react";
import { useNavigate } from "react-router-dom";

import { useAttachmentWorkspaceId } from "@/components/conversation/thread/attachment-context";
import { useFollowCreatedSession } from "@/components/links/use-follow-created-session";
import { awaitingPresentation, executionStatusPresentation, toneTextClass } from "@/components/session-status/session-status-indicator";
import { Button } from "@/components/ui/button";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { startProposedSession } from "@/lib/api/sessions";
import { COMPOSER_LAUNCH_BLOCKER_TEXT, useComposerLaunch } from "@/lib/assistant/composer/composer-launch";
import { dismissProposal, doProposalHere } from "@/lib/assistant/session-commands";
import { readRuntimeTransportState } from "@/lib/assistant/transport/transport-state-operations";
import type { SessionProposalEntry } from "@/lib/assistant/turn/session-proposal-layout";
import { HttpError } from "@/lib/http/http-error";
import { frontendLog } from "@/lib/logging/frontend-log";
import { notify } from "@/lib/notify";
import { FORK_BLOCKER_TEXT, useForkBlocker } from "@/lib/session-fork/fork-readiness";
import { useSessionStatus } from "@/lib/session-status/session-status-store";
import { cn } from "@/lib/utils";

type Props = { entries: readonly SessionProposalEntry[]; sessionId: number; interactive: boolean };

/** 这次会话里各提议开出的会话：快照的 `lineage.startedSessions`（事实在被开出一方的 `started_by`），按调用 id 查。 */
function useStartedSessions(): ReadonlyMap<string, number> {
  const started = useAuiState((state) => readRuntimeTransportState(state.thread.state)?.lineage.startedSessions);
  return new Map((started ?? []).map((entry) => [entry.toolCallId, entry.sessionId]));
}

/** 一行此刻的去向：开出了哪个会话、用户的结局，都没有就是待开始。全部来自后端事实，不乐观改。 */
type RowState = { kind: "started"; sessionId: number } | { kind: "resolved"; label: string } | { kind: "open" };

function rowState(entry: SessionProposalEntry, started: ReadonlyMap<string, number>): RowState {
  const startedId = started.get(entry.part.toolCallId);
  if (startedId !== undefined) return { kind: "started", sessionId: startedId };
  if (entry.part.proposalOutcome === "dismissed") return { kind: "resolved", label: "不再建议" };
  if (entry.part.proposalOutcome === "done_here") return { kind: "resolved", label: "已发到本会话" };
  return { kind: "open" };
}

function isUnavailable(cause: unknown): boolean {
  return cause instanceof HttpError && cause.status === 409;
}

function problemOf(cause: unknown): string {
  if (cause instanceof HttpError && cause.code === "FORK_TURN_UNSETTLED") return FORK_BLOCKER_TEXT.work_running;
  return isUnavailable(cause) ? "这次提议已不可用" : "操作失败，请重试";
}

/**
 * 回复下方的另开会话卡（`start_session`，同一回合的提议合成一张）：每行是一次提议。Agent 自己提议的由用户决定——
 * 开始、在这里做（本会话发出「在这里做」的消息）、不要了（✕）；用户在对话里要求的在调用里就开出了，行上直接是
 * 那个会话的状态与「打开」。去向全部读后端事实（见 `rowState`）；按钮只管请求在途与失败提示，成功后等快照推回。
 * 继承来的记录不是这个会话提的，只读。
 */
export function SessionProposalsCard({ entries, sessionId, interactive }: Props) {
  const started = useStartedSessions();
  // 跳转在卡片这一级记下：开始成功后快照常比响应先到，那一行会先换成「已开出」而卸载，行里记的跳转随之失效。
  const beginFollow = useFollowCreatedSession();
  const states = entries.map((entry) => rowState(entry, started));
  const startable = interactive ? entries.filter((_, i) => states[i].kind === "open") : [];
  const [startingAll, setStartingAll] = useState(false);
  const startAll = async () => {
    setStartingAll(true);
    let count = 0;
    const failures: unknown[] = [];
    // 逐条发：开始本来就按提议寻址，没有批量命令（同看板「全部停止」）。失败的行仍是「开始」，可单独重试。
    for (const entry of startable) {
      try {
        await startProposedSession(sessionId, entry.part.toolCallId);
        count += 1;
      } catch (cause) {
        failures.push(cause);
        void frontendLog(isUnavailable(cause) ? "INFO" : "ERROR", "session_proposal_start_failed", "全部开始时有一条没能开出", {
          data: { sessionId, toolCallId: entry.part.toolCallId, status: cause instanceof HttpError ? cause.status : null }, error: cause,
        });
      }
    }
    setStartingAll(false);
    if (count) notify.success(`已开出 ${count} 个会话`);
    if (failures.length) notify.error(`${failures.length} 个会话没能开出`, { error: failures[0], fallback: "请稍后重试" });
  };
  return (
    <section data-slot="session-proposals-card" aria-label="另开会话" className="border-border bg-card max-w-flow-card overflow-hidden rounded-xl border">
      <header className="bg-muted/60 flex items-center justify-between gap-3 px-4 py-2 text-2sm">
        <span className="text-foreground">{entries.length > 1 ? `${entries.length} 个新会话` : "新会话"}</span>
        {startable.length > 1 && (
          <Button type="button" variant="ghost" size="xs" disabled={startingAll} aria-busy={startingAll} onClick={() => void startAll()}>全部开始</Button>
        )}
      </header>
      <ul className="divide-border divide-y">
        {entries.map((entry, i) => (
          <ProposalRow key={entry.part.toolCallId} entry={entry} state={states[i]} sessionId={sessionId} interactive={interactive && !startingAll} beginFollow={beginFollow} />
        ))}
      </ul>
    </section>
  );
}

type BeginFollow = ReturnType<typeof useFollowCreatedSession>;

function ProposalRow({ entry, state, sessionId, interactive, beginFollow }: { entry: SessionProposalEntry; state: RowState; sessionId: number; interactive: boolean; beginFollow: BeginFollow }) {
  const { proposal } = entry;
  if (state.kind === "started") return <StartedRow title={proposal.title} startedId={state.sessionId} requested={proposal.initiation === "user_asked"} />;
  if (state.kind === "resolved") {
    return (
      <li data-slot="session-proposal-row" data-state="resolved" className="text-muted-foreground flex items-center justify-between gap-3 px-4 py-2.5 text-2sm">
        <span className="min-w-0 truncate">{proposal.title}</span>
        <span className="shrink-0">{state.label}</span>
      </li>
    );
  }
  return <OpenRow entry={entry} sessionId={sessionId} interactive={interactive} beginFollow={beginFollow} />;
}

/** 开出的会话：标题、它此刻的状态（会话状态推送）与「打开」。用户要求开出的另标一句，模型误判时看得出来。 */
function StartedRow({ title, startedId, requested }: { title: string; startedId: number; requested: boolean }) {
  const navigate = useNavigate();
  const status = useSessionStatus(startedId);
  const awaiting = awaitingPresentation(status);
  const execution = executionStatusPresentation(status?.executionStatus, true);
  return (
    <li data-slot="session-proposal-row" data-state="started" className="flex items-center justify-between gap-3 px-4 py-2.5 text-2sm">
      <span className="text-foreground min-w-0 truncate">{title}</span>
      <span className="text-muted-foreground flex shrink-0 items-center gap-3">
        {requested && <span>按你的要求开出</span>}
        {awaiting ? <span className={toneTextClass(awaiting.tone)}>{awaiting.label}</span>
          : execution && <span className={cn(execution.tone === "destructive" && "text-destructive")}>{execution.label}</span>}
        <Button type="button" variant="outline" size="xs" aria-label={`打开新会话：${title}`} onClick={() => navigate(`/sessions/${startedId}`)}>打开</Button>
      </span>
    </li>
  );
}

type Pending = "start" | "here" | "dismiss" | null;

/** 待开始的提议：两行预览（展开看全文与背景）、✕、在这里做、开始。 */
function OpenRow({ entry, sessionId, interactive, beginFollow }: { entry: SessionProposalEntry; sessionId: number; interactive: boolean; beginFollow: BeginFollow }) {
  const { proposal, part } = entry;
  const toolCallId = part.toolCallId;
  const [expanded, setExpanded] = useState(false);
  const [pending, setPending] = useState<Pending>(null);
  const [problem, setProblem] = useState<string | null>(null);

  const run = async (action: Exclude<Pending, null>, request: () => Promise<unknown>) => {
    setPending(action);
    setProblem(null);
    try {
      await request();
      void frontendLog("INFO", "session_proposal_action", "提议卡操作已受理", { data: { sessionId, toolCallId, action } });
    } catch (cause) {
      void frontendLog(isUnavailable(cause) ? "INFO" : "ERROR", "session_proposal_action_failed", "提议卡操作失败", {
        data: { sessionId, toolCallId, action, status: cause instanceof HttpError ? cause.status : null }, error: cause,
      });
      setProblem(problemOf(cause));
    } finally {
      setPending(null);
    }
  };
  const start = () => {
    const follow = beginFollow();
    return run("start", async () => {
      const target = await startProposedSession(sessionId, toolCallId);
      if (!follow(target.session_id)) notify.success("新会话已创建");
    });
  };
  const busy = pending !== null;
  // 带上下文开始就是一次分叉，同一条入口规则（`fork-readiness`）：截至这一回合交出去的工作还没了结时置灰、悬停说明。
  const turn = useAuiState((state) => state.message.metadata.custom?.turn as number);
  const forkBlocker = useForkBlocker(sessionId, turn, false);
  return (
    <li data-slot="session-proposal-row" data-state="open" className="flex flex-col gap-2 px-4 py-3">
      <div className="flex items-start justify-between gap-3">
        <div className="flex min-w-0 flex-col gap-1">
          <span className="text-foreground text-2sm font-medium">{proposal.title}</span>
          <button type="button" aria-expanded={expanded} onClick={() => setExpanded(!expanded)}
            className={cn("text-muted-foreground text-left text-2sm whitespace-pre-wrap break-words", !expanded && "line-clamp-2")}>
            {proposal.message}
          </button>
          {expanded && proposal.background && (
            <div className="text-muted-foreground text-2sm whitespace-pre-wrap break-words">
              <div className="text-foreground/70 mb-0.5 text-xs font-medium">背景</div>
              {proposal.background}
            </div>
          )}
        </div>
        {interactive && (
          <Button type="button" variant="ghost" size="icon-xs" aria-label={`不要这个会话：${proposal.title}`} disabled={busy}
            onClick={() => void run("dismiss", () => dismissProposal(sessionId, toolCallId))}>
            <XIcon />
          </Button>
        )}
      </div>
      <div className="flex items-center justify-between gap-3">
        <span className="text-muted-foreground text-xs">{proposal.context === "fork" ? "带着当前对话" : "全新会话"}</span>
        {interactive && (
          <span className="flex shrink-0 items-center gap-2">
            {problem && <span className="text-warning text-xs" role="alert">{problem}</span>}
            <DoHereButton sessionId={sessionId} title={proposal.title} disabled={busy}
              onDo={(launch) => void run("here", () => doProposalHere(sessionId, toolCallId, launch))} />
            {forkBlocker !== null && proposal.context === "fork" ? (
              // aria-disabled 而不是 disabled：禁用的按钮收不到悬停，提示条出不来。
              <Tooltip>
                <TooltipTrigger render={
                  <Button type="button" size="xs" aria-disabled className="aria-disabled:cursor-default aria-disabled:opacity-50"
                    aria-label={`开始新会话：${proposal.title}`} />
                }>开始</TooltipTrigger>
                <TooltipContent>{FORK_BLOCKER_TEXT[forkBlocker]}</TooltipContent>
              </Tooltip>
            ) : (
              <Button type="button" size="xs" disabled={busy} aria-busy={pending === "start"} aria-label={`开始新会话：${proposal.title}`} onClick={() => void start()}>开始</Button>
            )}
          </span>
        )}
      </div>
    </li>
  );
}

/** 「在这里做」用输入框此刻的发起配置（同发送）；配置不可用时按钮不可点，提示原因。 */
function DoHereButton({ sessionId, title, disabled, onDo }: { sessionId: number; title: string; disabled: boolean; onDo: (launch: { modelConfigId: string; reasoningEffort: string | null }) => void }) {
  const workspaceId = useAttachmentWorkspaceId();
  if (workspaceId === undefined) return null;
  return <DoHereWithLaunch sessionId={sessionId} workspaceId={workspaceId} title={title} disabled={disabled} onDo={onDo} />;
}

function DoHereWithLaunch({ sessionId, workspaceId, title, disabled, onDo }: { sessionId: number; workspaceId: number; title: string; disabled: boolean; onDo: (launch: { modelConfigId: string; reasoningEffort: string | null }) => void }) {
  const launch = useComposerLaunch({ sessionId, workspaceId });
  const blocked = launch.blocker !== null;
  return (
    <Button type="button" variant="ghost" size="xs" disabled={disabled || blocked} aria-label={`在这里做：${title}`}
      title={launch.blocker !== null ? COMPOSER_LAUNCH_BLOCKER_TEXT[launch.blocker] : undefined}
      onClick={() => launch.selection && onDo({ modelConfigId: launch.selection.modelConfigId, reasoningEffort: launch.selection.reasoningEffort })}>
      在这里做
    </Button>
  );
}
