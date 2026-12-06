import type { SessionStatus } from "./session-status-store";

/**
 * 侧栏一类列表上，一个会话此刻要不要引起你的注意、为什么。按「你要做什么」排优先级，同一时刻只取一个：
 *
 * 1. `approval` 待审批：终端命令停着等你批准，最急——不批它就不往下走；
 * 2. `answer` 待回答：Agent 问了你问题；
 * 3. `working` 进行中：Run 在跑（模型在思考或执行）；
 * 4. `waiting` 等待中：Run 挂起，等后台命令或子 Agent 的结果，到了自动继续。和「进行中」分开说：两者都不用你
 *    做什么，但一个在动、一个在等，混成一个会让等待看上去像卡住；
 * 5. `failed` 失败、你还没看；
 * 6. `unread` 完成、你还没看。
 *
 * 其余（已看过、被停下、没有 Run）是 null，列表上不留标记。在等你的两类与 Run 状态无关：Run 已停下时审批仍可能在等。
 * `viewing` 是你正开着这个会话：未读马上会被已读命令清掉（`use-mark-session-read.ts`），这里先不显示，免得闪一下。
 * 「看过」的定义就是「停在这个会话上」，有意不等正文渲染（理由与改动约束见 `use-mark-session-read.ts`）。
 * 会话页的「回到底部」用同一规则，输入取自本页 snapshot（`conversation-page-status.ts`），「没看过」由页面自己记。
 */
export type SessionAttention = "approval" | "answer" | "working" | "waiting" | "failed" | "unread";

export function sessionAttention(status: SessionStatus | null | undefined, viewing = false): SessionAttention | null {
  if (!status) return null;
  if (status.awaitingApprovals > 0) return "approval";
  if (status.awaitingDecisions > 0) return "answer";
  if (status.executionStatus === "running") return "working";
  if (status.executionStatus === "suspended") return "waiting";
  if (!status.unread || viewing) return null;
  return status.executionStatus === "failed" ? "failed" : "unread";
}
