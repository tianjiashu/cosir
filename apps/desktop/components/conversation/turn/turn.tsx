import { memo, useCallback, useLayoutEffect, useMemo, useRef, type ReactNode } from "react";
import { MessagePrimitive, useAuiState, useScrollLock } from "@assistant-ui/react";

import { MCPSignInCard } from "@/components/conversation/mcp-sign-in/mcp-sign-in-card";
import { CallRow } from "@/components/conversation/tools/call-row";
import { DeliverablesCard } from "@/components/conversation/tools/reply-presentation/deliverables-card";
import { NextStepCard } from "@/components/conversation/tools/reply-presentation/next-step-card";
import { NextStepTrace } from "@/components/conversation/tools/reply-presentation/next-step-trace";
import { SessionProposalsCard } from "@/components/conversation/tools/reply-presentation/session-proposals-card";
import { RenderErrorCard } from "@/components/render-isolation/render-error-card";
import { RenderIsolationBoundary } from "@/components/render-isolation/render-isolation-boundary";
import type { TransportActivity, TransportOutcome } from "@/lib/assistant/contract";
import { STOPPING_FEEDBACK } from "@/lib/assistant/turn/current-activity";
import { readToolArtifact } from "@/lib/assistant/tools/tool-artifact";
import { AgentMessageGroup } from "@/components/conversation/turn/agent-message-group";
import { turnAnswerMarkdown, visibleTurnBlock, type ActivityGroup, type TurnLayout, type CallItem } from "@/lib/assistant/turn/turn-layout";
import { isImageOnlyAnswer, turnAnswerClipboard } from "./turn-answer-clipboard";
import { ReportZone } from "./report-zone";
import { TEXT_PART_COMPONENTS } from "./markdown-part";
import { processKey, useDisclosure } from "@/lib/assistant/turn/disclosure-store";
import { ProcessBlock } from "./process-block";
import { ActivityStatus, CURRENT_ACTIVITY_SLOT } from "./thinking-label";
import { TurnError } from "./turn-error";
import { TurnFooter } from "./turn-footer";
import { LiveTurnHeading } from "./turn-heading";
import { useMountOnceVisible } from "./use-mount-once-visible";

export type TurnProps = {
  sessionId: number;
  readonly: boolean;
  /** 用户已请求停止 Session 的当前活动、尚未收敛。 */
  cancelling: boolean;
  /** 放进回合脚注的回复级操作；回合不知道它是什么。 */
  footerAction?: ReactNode;
};

/** 调用行按 part 下标订阅 assistant-ui 的 part：拿到 args 与 artifact，同一调用从排队到终态始终是这一行。 */
const CallRowByIndex = memo(function CallRowByIndex({ index, sessionId, interactive, readonly, sessionCancelling, visible, inherited }: { index: number; sessionId: number; interactive: boolean; readonly: boolean; sessionCancelling: boolean; visible: boolean; inherited: boolean }) {
  const part = useAuiState((state) => state.message.parts[index]);
  const awaitingApproval = useAuiState((state) => part?.type === "tool-call" && (state.message.metadata.custom?.turnLayout as TurnLayout | undefined)?.approvals.has(part.toolCallId) === true);
  const mounted = useMountOnceVisible(visible);
  if (!mounted) return null;
  if (part?.type !== "tool-call") return null;
  return (
    <RenderIsolationBoundary
      scope="part"
      resetKey={`call:${part.toolCallId}`}
      metadata={{ partId: part.toolCallId, partIndex: index, partType: "tool-call", renderer: "call-row", toolName: part.toolName }}
      fallback={({ onRetry }) => <RenderErrorCard scope="tool" label={part.toolName} onRetry={onRetry} />}
    >
      <CallRow
        visible={visible}
        inherited={inherited}
        readonly={readonly}
        sessionId={sessionId}
        toolCallId={part.toolCallId}
        toolName={part.toolName}
        args={(part.args ?? {}) as Record<string, unknown>}
        artifact={readToolArtifact(part.artifact)}
        interactive={interactive}
        sessionCancelling={sessionCancelling}
        awaitingApproval={awaitingApproval}
      />
    </RenderIsolationBoundary>
  );
});

/**
 * 一段正文：可见过才挂载（见 `useMountOnceVisible`）。打开落定的会话时，收起的过程里那几段旁白不解析、不渲染；
 * 回复正文（`layout.answer`）始终挂载，「复制回复」按渲染好的 DOM 取，必须拿得全。
 */
function NarrationByIndex({ index, visible, inAnswer }: { index: number; visible: boolean; inAnswer: boolean }) {
  const mounted = useMountOnceVisible(visible || inAnswer);
  if (!mounted) return null;
  return <div className="text-foreground"><MessagePrimitive.PartByIndex index={index} components={TEXT_PART_COMPONENTS} /></div>;
}

/**
 * 助手消息按原始 part 顺序保留稳定槽位，工具区间摘要、交付卡与正文交替。正常完成且有最终回复时隐藏过程：
 * 运行中看过的块落定后只隐藏、不卸载，正文 DOM 不动；没看过的（打开落定的会话时收起的过程）第一次展开才挂载。
 * 等你操作的调用在原位置常显（就地画成卡片，见 `CallRow`），文件结果独立保留。布局由 projectTurn 给出，活动计时读取 startedAt，
 * 终态读取 outcome.durationMs，不创造挂起原因或猜测模型最终答复。
 */
export function Turn({ sessionId, readonly, cancelling, footerAction }: TurnProps) {
  const messageId = useAuiState((state) => state.message.id);
  const custom = useAuiState((state) => state.message.metadata.custom);
  const turn = custom?.turn as number;
  const inherited = custom?.inherited === true;
  const outcome = (custom?.outcome ?? null) as TransportOutcome | null;
  const activity = (custom?.activity ?? null) as TransportActivity | null;
  const layout = custom.turnLayout as TurnLayout;
  const phase = layout.phase;
  const answerText = useMemo(() => turnAnswerMarkdown(layout), [layout]);
  const imageOnlyAnswer = useMemo(() => isImageOnlyAnswer(answerText), [answerText]);
  const answerIndexes = useMemo(() => new Set(layout.answer.map(({ index }) => index)), [layout]);
  const interactive = !readonly && !inherited;
  const renderCall = useCallback((item: CallItem, visible: boolean) => <CallRowByIndex index={item.index} sessionId={sessionId} interactive={interactive} readonly={readonly} sessionCancelling={cancelling} visible={visible} inherited={inherited} />, [sessionId, interactive, readonly, cancelling, inherited]);

  const [processOpen, setProcessOpen] = useDisclosure(sessionId, processKey(messageId), layout.defaultProcessOpen);
  const root = useRef<HTMLDivElement>(null);
  // 焦点不能留在隐藏元素上，交给标题，再按一次就能展开回去。过程收起和块失去常显条件（审批
  // 决定完、当前活动切走）都会隐藏元素，所以每次提交都查，不在焦点里时只有一次 contains。
  // 焦点事实只读 DOM：不用 React 状态镜像，获得焦点的按钮随工具结束卸载时收不到 blur。
  useLayoutEffect(() => {
    const active = document.activeElement;
    if (root.current?.contains(active) && active?.closest("[hidden]")) {
      root.current.querySelector<HTMLElement>('[data-slot="process-head"]')?.focus({ preventScroll: true });
    }
  });
  const lockScroll = useScrollLock(root, 0);
  // 停止是界面暂态，布局层拿不到：有运行中的活动段就让它说「正在停止…」，没有（正在输出旁白）才单独出一行。
  const stopping = cancelling && phase !== "settled";
  const stoppingSegment = stopping ? layout.blocks.find((block): block is ActivityGroup => block.kind === "activity" && block.live !== null)?.key : undefined;
  // 下一步建议只在「会话最后一条回复、Run 正常完成」时可点：用户发了任何消息、或又有新回复，它就过期，
  // 已落定的回合留过期痕迹；运行中与挂起时都不画，免得先出痕迹再换成卡片。
  const isLast = useAuiState((state) => state.message.isLast);
  const nextStepActionable = isLast && interactive && outcome?.status === "completed";

  return (
    <div ref={root}
      data-slot="turn" data-inherited={inherited || undefined} data-phase={phase} className="flex min-w-0 flex-col gap-3">
      <LiveTurnHeading layout={layout} outcome={outcome} startedAt={activity?.startedAt}
        open={processOpen} onToggle={() => { lockScroll(); setProcessOpen(!processOpen); }} />
      {layout.blocks.map((block) => {
        const hidden = !visibleTurnBlock(block, processOpen);
        return <div key={block.kind === "activity" ? `activity:${block.key}` : `part:${block.index}`}
          hidden={hidden}
          data-slot={block.kind === "narration" ? "prose-part" : block.kind === "deliverables" ? "deliverables-part" : "process-part"} data-part-index={block.index} className="min-w-0">
          {block.kind === "narration" ? <NarrationByIndex index={block.index} visible={!hidden} inAnswer={answerIndexes.has(block.index)} />
            : block.kind === "agents" ? <AgentMessageGroup sessionId={sessionId} messageId={messageId} group={block} />
            : block.kind === "standalone" ? <CallRowByIndex index={block.index} sessionId={sessionId} interactive={interactive} readonly={readonly} sessionCancelling={cancelling} visible={!hidden} inherited={inherited} />
            : block.kind === "deliverables" ? <RenderIsolationBoundary
              scope="part"
              resetKey={`deliverables:${block.part.toolCallId}`}
              metadata={{ renderer: "deliverables-card", partId: block.part.toolCallId, partIndex: block.index }}
              fallback={({ onRetry }) => <RenderErrorCard scope="part" label="交付物" onRetry={onRetry} />}
            ><DeliverablesCard card={block} sessionId={sessionId} /></RenderIsolationBoundary>
            : <ProcessBlock sessionId={sessionId} messageId={messageId} group={block} feedback={block.key === stoppingSegment ? STOPPING_FEEDBACK : undefined} visible={!hidden} renderCall={renderCall} />}
        </div>;
      })}
      {stopping && stoppingSegment === undefined && <div className={CURRENT_ACTIVITY_SLOT}><ActivityStatus feedback={STOPPING_FEEDBACK} /></div>}
      {layout.stopped && <p data-slot="partial-reply" className="text-muted-foreground text-2sm">{answerText.trim() ? "回复可能尚未完成。" : "尚未生成回复。"}</p>}
      <ReportZone inherited={inherited} sessionId={sessionId} reports={layout.reports} interactive={interactive} />
      {/* 另开会话卡挂在回复下方、各阶段常显：提议要等用户处理，不随过程收起，也不像下一步建议那样等落定。 */}
      {layout.proposals.length > 0 && <RenderIsolationBoundary
        scope="part"
        resetKey={`proposals:${layout.proposals[0].part.toolCallId}`}
        metadata={{ renderer: "session-proposals-card", partId: layout.proposals[0].part.toolCallId, partIndex: layout.proposals[0].index }}
        fallback={({ onRetry }) => <RenderErrorCard scope="part" label="另开会话" onRetry={onRetry} />}
      ><SessionProposalsCard entries={layout.proposals} sessionId={sessionId} interactive={interactive} /></RenderIsolationBoundary>}
      {/* 需要登录卡同样挂在回复下方、各阶段常显：失败的调用行收在过程里，收起时用户也得看到要去登录。 */}
      {layout.signIns.length > 0 && <RenderIsolationBoundary
        scope="part"
        resetKey={`mcp-sign-in:${layout.signIns[0].index}`}
        metadata={{ renderer: "mcp-sign-in-card", partIndex: layout.signIns[0].index }}
        fallback={({ onRetry }) => <RenderErrorCard scope="part" label="需要登录的 MCP 服务" onRetry={onRetry} />}
      ><MCPSignInCard entries={layout.signIns} interactive={interactive} /></RenderIsolationBoundary>}
      {layout.nextStep && phase === "settled" && (nextStepActionable
        ? <NextStepCard offer={layout.nextStep.offer} sessionId={sessionId} />
        : <NextStepTrace offer={layout.nextStep.offer} toolCallId={layout.nextStep.part.toolCallId} sessionId={sessionId} />)}
      <TurnError />
      {!layout.intro && <div>
        <TurnFooter
          sessionId={sessionId}
          messageId={messageId}
          turn={turn}
          inherited={inherited}
          outcome={outcome}
          activity={activity}
          hasAnswer={answerText.trim() !== ""}
          copyAnswer={imageOnlyAnswer ? null : () => turnAnswerClipboard(root.current!, layout)}
          hasFinalReply={layout.hasFinalReply}
          action={footerAction}
        />
      </div>}
    </div>
  );
}
