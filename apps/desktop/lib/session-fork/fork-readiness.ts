import { boardItemActive, useBoardItems, type BoardItem } from "@/lib/background-tasks/board-items";

/**
 * 截至某一回合的对话现在能不能复制成新会话（手动分叉、带上下文开出提议），不能的话为什么。
 *
 * 规则在后端 `ForkSource.require_settled`：截至这一回合交出去的工作（后台命令、委派的子 Agent）都要了结，分叉才只
 * 复制静止的历史。这里按看板（条目带发起它的回合）与回复自己的活动预判，只用来置灰与悬停说明，入口不隐藏；最终
 * 以后端为准（被拒时 409 `FORK_TURN_UNSETTLED`）。按回合预判比后端稍严：提议所在回合里、提议之后发起的工作也会让它
 * 置灰，只会让用户多等，不会放行错误的分叉。
 */
export type ForkBlocker = "reply_running" | "work_running";

export const FORK_BLOCKER_TEXT: Record<ForkBlocker, string> = {
  reply_running: "这条回复还在进行，结束后才能分叉",
  work_running: "截至这里交出去的后台任务还没结束，结束后才能复制这段对话",
};

export function forkBlocker(items: readonly BoardItem[], turn: number, replyRunning: boolean): ForkBlocker | null {
  if (replyRunning) return "reply_running";
  return items.some((item) => item.entry.turn <= turn && boardItemActive(item)) ? "work_running" : null;
}

export function useForkBlocker(sessionId: number, turn: number, replyRunning: boolean): ForkBlocker | null {
  return forkBlocker(useBoardItems(sessionId), turn, replyRunning);
}
