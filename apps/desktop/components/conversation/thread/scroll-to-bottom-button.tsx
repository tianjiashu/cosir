import { ThreadPrimitive, useAuiState, useThreadViewport, useThreadViewportStore, type AssistantState } from "@assistant-ui/react";
import { ArrowDownIcon } from "lucide-react";
import { useEffect, useRef, useState, type FC } from "react";

import type { AwaitingAttention } from "@/components/conversation/tools/awaiting/awaiting-frame";
import { attentionPresentation, awaitingPresentation, toneTextClass } from "@/components/session-status/session-status-indicator";
import { TooltipIconButton } from "@/components/ui/tooltip-icon-button";
import { isActiveRunStatus } from "@/lib/assistant/contract";
import { readRuntimeTransportState } from "@/lib/assistant/transport/transport-state-operations";
import { conversationPageStatus } from "@/lib/session-status/conversation-page-status";
import { sessionAttention, type SessionAttention } from "@/lib/session-status/session-attention";
import type { SessionStatus } from "@/lib/session-status/session-status-store";
import { cn } from "@/lib/utils";

/**
 * 会话页的「回到底部」：同时说下面有什么要你注意。类别与优先级就是侧栏那一套（`sessionAttention`，输入见
 * `conversationPageStatus`），说法沿用 `awaitingPresentation`，形态只按「要不要你动手」分两种：
 *
 * - 胶囊（要你动手）：待审批、待回答。图标与色调同侧栏，多于一个带数量。挡住 Run 的卡片都在对话底部（批准卡挂在
 *   消息之后，提问卡在当前回复末尾），所以点击照常滚到底，再把那张卡闪一下，告诉你是哪一张。
 * - 圆形加标记（告诉你一声）：进行中外圈转动；落定时你不在底部、之后还没回到底部，按结局加圆点（失败红、完成蓝）。
 *
 * 贴底时 primitive 禁用按钮、样式上淡出，各形态都一样。无障碍名称固定为「回到底部」，状态放在描述里。
 *
 * 不用平滑滚动：它要逐行穿过未测量的行，总高度一路在变，库每次变化都重发滚动、动画从头开始，长对话几秒
 * 都到不了底。即时跳过中间、只测量底部几行；但跳到底后底部几行按实测修正高度，虚拟列表随之修正 scrollTop，
 * 而 Run 活动时库因顶部锚点不再重发，停在离底几百像素处（按钮不消失、卡片可能只露一半），所以点击后由
 * `settleAtBottom` 补到真正的底部。只在用户点击时做，不碰运行中的锚定。
 * 轮廓用低透明度 ring 而非实色边框：浅色下靠柔和阴影浮起，深色下阴影不可见，靠 ring 保留轮廓。
 */
export const ScrollToBottomButton: FC = () => {
  const isAtBottom = useThreadViewport((state) => state.isAtBottom);
  // 逐项只选原始值：选出对象会让每个流式 token 都重渲染这颗按钮。
  const executionStatus = useAuiState((state) => pageStatus(state)?.executionStatus ?? null);
  const awaitingApprovals = useAuiState((state) => pageStatus(state)?.awaitingApprovals ?? 0);
  const awaitingDecisions = useAuiState((state) => pageStatus(state)?.awaitingDecisions ?? 0);
  const status: SessionStatus = { executionStatus, awaitingApprovals, awaitingDecisions, unread: useUnseenSettle(executionStatus, isAtBottom) };
  const attention = sessionAttention(status);
  const awaitingKind = attention !== null && isAwaiting(attention) ? attention : null;
  const awaiting = awaitingKind && awaitingPresentation(status);
  const viewportStore = useThreadViewportStore();

  return (
    <ThreadPrimitive.ScrollToBottom
      render={
        <TooltipIconButton
          tooltip="回到底部"
          variant="ghost"
          aria-label="回到底部"
          aria-description={attention ? attentionPresentation(attention, status).label : undefined}
          data-attention={attention ?? undefined}
          onClick={() => settleAtBottom(viewportStore.getState().element.viewport, awaitingKind)}
          className={cn(
            "bg-background hover:bg-muted/60 absolute -top-11 self-center rounded-full shadow-raised transition-[opacity,translate] duration-150 disabled:translate-y-1 disabled:opacity-0 [&_svg]:size-4",
            // 只用 size 与内边距定尺寸：TooltipIconButton 自带 size-6 p-1，混用 h/w 时谁生效取决于样式输出顺序。
            awaiting ? "size-auto px-3 py-2 text-xs font-medium" : "text-muted-foreground hover:text-foreground size-8 p-0",
          )}
        />
      }
    >
      {awaiting ? (
        <span className={cn("flex items-center gap-1.5", toneTextClass(awaiting.tone))}>
          <awaiting.icon aria-hidden="true" />
          <span data-slot="attention-label">{awaiting.label}</span>
          <ArrowDownIcon aria-hidden="true" />
        </span>
      ) : <RoundMarker attention={attention !== null && !isAwaiting(attention) ? attention : null} />}
    </ThreadPrimitive.ScrollToBottom>
  );
};

function isAwaiting(attention: SessionAttention): attention is AwaitingAttention {
  return attention === "approval" || attention === "answer";
}

/** 未读由 `useUnseenSettle` 另给，这里一律按「没看过」为假求值，只取 snapshot 里的事实。 */
function pageStatus(state: AssistantState): SessionStatus | null {
  const transport = readRuntimeTransportState(state.thread.state);
  return transport ? conversationPageStatus(transport, false) : null;
}

/** 圆形：进行中外圈转动（减少动态效果时停转，仍是一圈轮廓），未读按结局在右上角压一个圆点，色调同侧栏。 */
function RoundMarker({ attention }: { attention: Exclude<SessionAttention, AwaitingAttention> | null }) {
  return (
    <>
      <ArrowDownIcon aria-hidden="true" />
      {attention === "working" && (
        <span aria-hidden="true" className="border-t-foreground/60 absolute -inset-0.5 animate-spin rounded-full border-2 border-transparent motion-reduce:animate-none" />
      )}
      {(attention === "failed" || attention === "unread") && (
        <span aria-hidden="true" className={cn("ring-background absolute top-0 right-0 size-2 rounded-full ring-2", attention === "failed" ? "bg-destructive" : "bg-info")} />
      )}
    </>
  );
}

/**
 * 会话页的「没看过」：活动从活动态落到完成或失败时你不在底部，就记下，直到你回到底部。与 frame store 的
 * `emitActivityTransition` 同一判定（只认这一页看着它落定的那次）；打开时已经落定的会话不算——推送的未读
 * 在你打开时就已清掉，这里也不补。被停下不提醒：是你停的。
 */
function useUnseenSettle(status: string | null, isAtBottom: boolean): boolean {
  const previous = useRef(status);
  const [unseen, setUnseen] = useState(false);
  useEffect(() => {
    const before = previous.current;
    previous.current = status;
    if (before === status) return;
    if (isActiveRunStatus(before) && (status === "completed" || status === "failed")) setUnseen(!isAtBottom);
    else if (isActiveRunStatus(status)) setUnseen(false);
  }, [status, isAtBottom]);
  useEffect(() => {
    if (isAtBottom) setUnseen(false);
  }, [isAtBottom]);
  return unseen;
}

/**
 * 用户点了之后补到真正的底部：primitive 先跑这里、再即时滚动，从下一帧起每帧贴底一次，直到连续两帧不再变化
 * （至多 20 帧，行高收敛通常两三帧），到底后库的滚动监听自然把按钮置为贴底。中途用户自己滚动（按下指针、滚轮）
 * 就停手，不和用户抢。到底后把挡住 Run 的那张卡闪一圈描边，告诉你是哪一张；减少动态效果时不闪。
 */
function settleAtBottom(viewport: HTMLElement | null, attention: AwaitingAttention | null): void {
  if (!viewport) return;
  let stopped = false;
  const stop = () => { stopped = true; };
  viewport.addEventListener("wheel", stop, { once: true, passive: true });
  viewport.addEventListener("pointerdown", stop, { once: true });
  let stable = 0;
  let frames = 0;
  const step = () => {
    if (stopped) return finish();
    const gap = viewport.scrollHeight - viewport.scrollTop - viewport.clientHeight;
    if (gap > 1) {
      stable = 0;
      viewport.scrollTop = viewport.scrollHeight;
    } else stable += 1;
    frames += 1;
    if (stable >= 2 || frames >= 20) return finish();
    requestAnimationFrame(step);
  };
  const finish = () => {
    viewport.removeEventListener("wheel", stop);
    viewport.removeEventListener("pointerdown", stop);
    if (stopped || !attention || window.matchMedia("(prefers-reduced-motion: reduce)").matches) return;
    viewport.querySelector<HTMLElement>(`[data-slot="awaiting-card"][data-attention="${attention}"]`)?.animate(
      [
        { boxShadow: "0 0 0 3px color-mix(in oklab, var(--info) 45%, transparent)" },
        { boxShadow: "0 0 0 0 transparent" },
      ],
      { duration: 1200, easing: "ease-out" },
    );
  };
  requestAnimationFrame(step);
}
