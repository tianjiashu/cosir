import { create } from "zustand";
import type { TransportActivity } from "./contract";
import { RemovalRegistry, sessionRemoval } from "@/lib/removal/removal-registry";
import type { SessionStatus } from "@/lib/session-status/session-status-store";

/**
 * 一种操作一个槽位：同一调用的停止、转后台和决定是三件事，互不占用，后端的并发裁决不靠前端串行。
 * 终端批准按批准请求 id 寻址（`approval:`）：它显示在页面所属会话上，调用 id 只在来源会话内唯一。
 * 配置提议的三个命令（应用、完成、放弃）各一个槽位，对话卡与停靠区的审阅共用（见 `configuration-proposal/proposal-commands`）。
 */
export type ProposalCommand = "apply" | "finish" | "dismiss";
export type CommandTarget = "session" | `stop:${string}` | `background:${string}` | `decision:${string}` | `approval:${string}` | `proposal-${ProposalCommand}:${string}`;
export type CommandRequest = {
  token: object;
  phase: "sending" | "syncing";
  error: string | null;
};
type Requests = Record<number, Partial<Record<CommandTarget, CommandRequest>>>;

/**
 * 跨界面的命令暂态，不是执行事实：同一命令在对话、看板、面板上共用一个「进行中」，切换视图不清除。
 * 「进行中」要能结束：请求一律有时限，由 `session-commands` 的占位入口（`runSlotCommand`）施加，超时按结果未知结算、可重试。
 *
 * 只有 Session 停止需要对账：它的按钮一直在，要知道何时不再显示「停止中」。前端看不到 Run，对账只看
 * 当前活动是否离开活动态；增量帧里停下与新 Run 开出总在不同帧，只有订阅断开重连拿到的完整快照会把
 * 二者并在一起，所以订阅断开时转为「待确认」（见 {@link markSessionRequestsUnsynced}）。工具调用级的按钮
 * 只在目标存活时渲染（存活由目标自身的事实决定：调用的 canonical），所以它们的条目
 * 不用对账，调用 id 不复用，残留条目也不可见；按钮与失败提示的渲染条件里不能带槽位状态。
 */
export const useCommandRequests = create<{ sessions: Requests }>(() => ({ sessions: {} }));
const observed = new Map<number, TransportActivity | null>();

function stopSettled(activity: TransportActivity | null): boolean {
  return !(activity?.status === "running" || activity?.status === "suspended");
}

export const stopTarget = (id: string): CommandTarget => `stop:${id}`;
export const backgroundTarget = (id: string): CommandTarget => `background:${id}`;
export const decisionTarget = (id: string): CommandTarget => `decision:${id}`;
export const approvalTarget = (id: string): CommandTarget => `approval:${id}`;
export const proposalTarget = (command: ProposalCommand, id: string): CommandTarget => `proposal-${command}:${id}`;

export function useCommandRequest(sessionId: number, target: CommandTarget): CommandRequest | undefined {
  return useCommandRequests((state) => state.sessions[sessionId]?.[target]);
}
/** 结果未知时可以重试：停止幂等，决定由后端判重（重复提交只会 409）。 */
export function commandPending(request: CommandRequest | undefined): boolean {
  return !!request && request.error === null;
}
/**
 * 应用级状态流的对账：只结算没有对话订阅在观察的 Session（如委派行里停止的子会话）。被观察的
 * Session 只认对话订阅——回合按它渲染，两条连接各自到达，状态流先到时提前清掉「停止中」，回合
 * 还停在 running，旧的当前活动会被顶回来一下。
 */
export function reconcileSessionStatuses(sessions: Readonly<Record<number, SessionStatus>>): void {
  for (const [id, { executionStatus }] of Object.entries(sessions)) {
    if (observed.has(Number(id))) continue;
    if (executionStatus !== null && !["running", "suspended"].includes(executionStatus)) settleCommand(Number(id), "session");
  }
}
/**
 * 订阅断开时可能错过「停下、又开出新运行」的边界，不再声称正在停止：转为待确认、可重试。
 * 传 `sessionId` 是这个 Session 的对话订阅断开；不传是应用级状态流断开，只作用于它负责结算的、
 * 没有对话订阅在观察的 Session（与 {@link reconcileSessionStatuses} 同一归属）。
 */
export function markSessionRequestsUnsynced(sessionId?: number): void {
  useCommandRequests.setState(state => {
    const sessions = { ...state.sessions };
    let changed = false;
    for (const [id, bucket] of Object.entries(sessions)) {
      if (sessionId === undefined ? observed.has(Number(id)) : Number(id) !== sessionId) continue;
      if (!bucket.session || bucket.session.error) continue;
      sessions[Number(id)] = {
        ...bucket,
        session: { ...bucket.session, phase: "syncing", error: "停止结果待确认，可手动重试停止。" },
      };
      changed = true;
    }
    return changed ? { sessions } : state;
  });
}
export function beginCommand(sessionId: number, target: CommandTarget): CommandRequest | null {
  if (commandPending(useCommandRequests.getState().sessions[sessionId]?.[target])) return null;
  const request: CommandRequest = { token: {}, phase: "sending", error: null };
  useCommandRequests.setState((state) => ({ sessions: { ...state.sessions, [sessionId]: { ...state.sessions[sessionId], [target]: request } } }));
  return request;
}
/** token 防止迟到的 HTTP 响应复活已被订阅收尾的请求。 */
export function finishCommand(sessionId: number, target: CommandTarget, request: CommandRequest, result: "accepted" | "rejected" | "unknown", error: string | null = null): void {
  useCommandRequests.setState((state) => {
    const current = state.sessions[sessionId]?.[target];
    if (current?.token !== request.token) return state;
    const bucket = { ...state.sessions[sessionId] };
    const settled = target === "session" && observed.has(sessionId) && stopSettled(observed.get(sessionId) ?? null);
    if (result === "rejected" || settled) delete bucket[target];
    else bucket[target] = { ...current, phase: "syncing", error: error ?? current.error };
    return { sessions: { ...state.sessions, [sessionId]: bucket } };
  });
}
function settleCommand(sessionId: number, target: CommandTarget): void {
  useCommandRequests.setState((state) => {
    if (!state.sessions[sessionId]?.[target]) return state;
    const bucket = { ...state.sessions[sessionId] };
    delete bucket[target];
    return { sessions: { ...state.sessions, [sessionId]: bucket } };
  });
}

/** canonical 发布时的唯一观察入口。 */
export function reconcileCommands(sessionId: number, activity: TransportActivity | null): void {
  observed.set(sessionId, activity);
  const request = useCommandRequests.getState().sessions[sessionId]?.session;
  if (request && stopSettled(activity)) settleCommand(sessionId, "session");
}

/** 这个 Session 不再被观察：离开页面后的旧快照不能再用来判定别处发起的停止。 */
export function releaseCommandObservation(sessionId: number): void {
  observed.delete(sessionId);
}
sessionRemoval.register("command-requests", (isGone) => {
  const { kept, released } = RemovalRegistry.partition(useCommandRequests.getState().sessions, isGone);
  if (released.length) useCommandRequests.setState({ sessions: kept });
  const unobserved = [...observed.keys()].filter(isGone);
  for (const id of unobserved) observed.delete(id);
  return [...new Set([...released, ...unobserved])];
});
