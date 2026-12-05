import type { TerminalApproval } from "@/lib/assistant/contract";

const cache = new WeakMap<readonly TerminalApproval[], ReadonlySet<string>>();

/**
 * 页面上在等终端批准的调用 id（snapshot `terminal.approvals`）。批准是进程内状态，不在工具 part 上
 * （part 的 `awaitingUser` 只属于 HITL），调用行与活动段都经这里按 `toolCallId` 接上——与看板同一种做法。
 *
 * 只按 id 认：页面上也有子 Agent 发起的批准，但调用 id 在会话内唯一、跨会话是厂商随机生成的长 id，
 * 不会与本会话的调用相撞，所以不再比来源会话。按数组身份缓存：snapshot 不变时数组不变，集合身份也不变，
 * 渲染上下文据此判断无需重建（`transport-frame-store` 的 `sameContext`）。
 */
export function approvalCallIds(approvals: readonly TerminalApproval[]): ReadonlySet<string> {
  let ids = cache.get(approvals);
  if (!ids) {
    ids = new Set(approvals.map((approval) => approval.toolCallId));
    cache.set(approvals, ids);
  }
  return ids;
}
