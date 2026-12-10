import { awaitingPresentation, executionStatusPresentation, toneTextClass } from "@/components/session-status/session-status-indicator";
import { useSessionStatus } from "@/lib/session-status/session-status-store";
import { PLAIN_EXCERPT_BLOCK } from "@/lib/text-selection/excerpt-blocks";
import { excerptSession, excerptSource } from "@/lib/text-selection/excerpt-origin";
import { cn } from "@/lib/utils";
import { useOpenSession } from "@/components/links/use-open-session";
import { CallOpenButton } from "../call-open-button";
import type { CallView } from "../call-view";
import { DetailSurface } from "./detail-parts";
import { ResultCopyScope } from "../result-copy";
import { readAgentSessionResultDisplay, readDelegationDisplay, type AgentSessionResultDisplay } from "../child-agent-display";

/**
 * 子会话此刻的状态：运行中、异常（失败、已停止、等待结果）或在等你（待审批、待回答）。派生调用当场完成，`completed` 只表示
 * 子会话已建好、任务说明已投递，调用行没有扫光——子会话还在跑只能由这里说；完成是常态，不说话。
 * 读会话状态推送而不是展示数据：展示数据是调用那一刻的快照，子 Run 之后还会变；推送还没到（null）时不显示，不猜。
 */
function ChildSessionProblem({ childSessionId }: { childSessionId: number | undefined; }) {
  const status = useSessionStatus(childSessionId);
  const awaiting = awaitingPresentation(status);
  const presentation = executionStatusPresentation(status?.executionStatus);
  if (awaiting) return <span className={toneTextClass(awaiting.tone)}>{awaiting.label}</span>;
  if (!presentation) return null;
  return <span className={cn(presentation.tone === "destructive" && "text-destructive")}>{presentation.label}</span>;
}

/**
 * `delegation-result`（`delegate_task`）：委派建出的子 Agent 在看板上（对齐 Claude Code），它的状态、打开与停止都在
 * 那里，时间线这一行点击进看板（`detailsLiveOnBoard`，在那里裁掉这里的状态与打开；分叉继承来的委派也在看板上）。看板之外的面
 * （子 Agent 阅读器里的委派）没有别的入口，这里给「打开」（进看板的子会话视图，替换当前看的子会话）。子会话此刻的状态只对
 * 自己的委派有意义：继承记录里的子 Agent 属于分叉来源，不显示它的实时状态。
 */
export const delegationView: CallView = (data, context) => {
  const display = readDelegationDisplay(data);
  if (!display) return null;
  const openable = display.childSessionId !== undefined && !context.onBoard;
  return {
    status: openable && !context.inherited ? <ChildSessionProblem childSessionId={display.childSessionId!} /> : undefined,
    actions: openable ? <OpenDelegatedSession sessionId={display.childSessionId!} title={display.title ?? "子 Agent"} /> : undefined,
    detail: typeof context.args.message === "string" ? { render: () => <DetailSurface className="text-muted-foreground whitespace-pre-wrap break-words"><span {...PLAIN_EXCERPT_BLOCK} {...excerptSource("reply")}>{context.args.message as string}</span></DetailSurface> } : undefined,
  };
};

function OpenDelegatedSession({ sessionId, title }: { sessionId: number; title: string }) {
  const openSession = useOpenSession();
  return <CallOpenButton label={`打开子 Agent：${title}`} onClick={() => void openSession(sessionId, title)} />;
}

/** 打开对方（按 Session 类型跳路由或进看板）；停止只在看板上。 */
function AgentSessionActions({ display }: { display: AgentSessionResultDisplay; }) {
  const openSession = useOpenSession();
  const title = display.agentName ?? "会话";
  return <CallOpenButton label={`打开会话：${title}`} onClick={() => void openSession(display.sessionId, title)} />;
}

/**
 * `agent-session-result`（`session_send` / `session_read` / `session_stop`）：展开体是对方落定后的最终输出（读取进度时才有），
 * 可选中摘录（出处是对方的回复），右上角悬停出「复制输出」。
 * 「打开会话」总在（只是跳过去看）；对方此刻的状态只在自己读取时显示，继承记录不显示来源时代之后的实时状态。
 */
export const agentSessionResultView: CallView = (data, context) => {
  const result = readAgentSessionResultDisplay(data);
  if (!result) return null;
  const live = result.operation === "read" && !context.inherited;
  return {
    meta: live ? undefined : result.agentName,
    status: live ? <ChildSessionProblem childSessionId={result.sessionId} /> : undefined,
    detail: result.finalOutput || result.endReason ? {
      render: () => {
        const surface = (
          <DetailSurface className="space-y-1">
            {result.endReason && <p className="text-warning">{result.endReason}</p>}
            {result.finalOutput && <p {...PLAIN_EXCERPT_BLOCK} {...excerptSource("reply")} {...excerptSession(result.sessionId, result.agentName)} className="text-muted-foreground break-words whitespace-pre-wrap">{result.finalOutput}</p>}
          </DetailSurface>
        );
        // 复制的是最终输出原文；只有结束原因（没有输出）时没有可复制的正文。
        const output = result.finalOutput;
        return output ? (
          <ResultCopyScope buttonClassName="bg-surface top-1 right-1" copy={{ label: "复制输出", getText: () => output, logEvent: "agent_session_output_copy_failed", logData: { sessionId: result.sessionId, toolCallId: context.toolCallId } }}>
            {surface}
          </ResultCopyScope>
        ) : surface;
      },
    } : undefined,
    actions: <AgentSessionActions display={result} />,
  };
};
