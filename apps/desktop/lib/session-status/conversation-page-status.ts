import type { TransportState } from "@/lib/assistant/contract";
import type { SessionStatus } from "./session-status-store";

/**
 * 会话页上「这个会话要不要你注意」的输入：与推送 store 同形，交给同一个 `sessionAttention` 排优先级，
 * 所以会话页箭头与侧栏说的永远是同一类提醒、同一种说法。
 *
 * 只读会话页自己的 snapshot、不读推送 store：等待卡片按 snapshot 渲染，箭头与卡片必须同源，否则两条推送之间
 * 会出现「卡片已到、箭头未变」的时间差。不写入 store（store 的唯一写入方是推送连接）。
 *
 * - 待审批：页面上等你的终端批准（`terminal.approvals`，含子 Agent 发起、显示在这一页的）。
 * - 待回答：最后一条回复里等你决定的调用（`awaitingUser`）。等待只属于当前 Run，新输入会结束它，所以不扫历史。
 * - 未读：推送的 `unread` 在你打开会话时就被清掉，会话页的「没看过」只有页面知道，由调用方传入
 *   （见 `scroll-to-bottom-button.tsx`：落定时不在底部、之后还没回到底部）。
 */
export function conversationPageStatus(state: TransportState, unseenSettle: boolean): SessionStatus {
  return {
    executionStatus: state.activity?.status ?? null,
    awaitingApprovals: state.terminal.approvals.length,
    awaitingDecisions: awaitingDecisions(state),
    unread: unseenSettle,
  };
}

function awaitingDecisions(state: TransportState): number {
  const reply = state.messages.findLast((message) => message.role === "assistant");
  if (!reply) return 0;
  let count = 0;
  for (const part of reply.parts) if (part.type === "tool-call" && part.awaitingUser) count += 1;
  return count;
}
