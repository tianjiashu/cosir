import { forgetDisclosureHeight } from "./message-height-cache";
import { create } from "zustand";

import { RemovalRegistry, sessionRemoval } from "@/lib/removal/removal-registry";

/**
 * 回合内各区的开合状态，按 Session 分桶、不持久化。
 *
 * 为什么不放组件局部 state：虚拟列表卸载再挂载会丢开合。这里只记用户覆盖（true / false），没有覆盖时
 * 由组件按规则给默认值（过程区有最终回复且正常完成时收起；普通工具组和时间线终端详情默认收起），所以阶段变化不会被旧覆盖卡住——
 * 覆盖只在用户点过之后才存在。
 *
 * 键：`process:{messageId}`（过程区）、`call:{toolCallId}`（调用行与后台看板条目：同一次调用的详情）、
 * `activity:{messageId}:{intervalKey}`（工具区间）、`agent:{messageId}:{slot}`（消息里的一封来信或一个来信组）、`user:{messageId}`（长用户消息的「显示全部」）、
 * `next-step:{toolCallId}`（过期的下一步建议）。Session 删除时整桶丢掉（`sessionRemoval`）。
 */
export type DisclosureKey = "fork-history" | `terminal-reader:${string}` | `terminal-command:${string}` | `process:${string}` | `call:${string}` | `activity:${string}:${string}` | `agent:${string}:${string}` | `file:${string}:${string}` | `file-ops:${string}:${string}` | `changes:${string}` | `user:${string}` | `next-step:${string}`;

export const activityKey = (messageId: string, intervalKey: string): DisclosureKey => `activity:${messageId}:${intervalKey}`;
export const agentKey = (messageId: string, slot: string): DisclosureKey => `agent:${messageId}:${slot}`;
export const userMessageKey = (messageId: string): DisclosureKey => `user:${messageId}`;
export const fileKey = (messageId: string, path: string): DisclosureKey => `file:${messageId}:${path}`;
/** 改动卡里某个文件的逐次操作历史：净变化之下的一层，默认收起。 */
export const fileOperationsKey = (messageId: string, path: string): DisclosureKey => `file-ops:${messageId}:${path}`;
/** 改动卡整体在「高度上限」与「全高」之间的开合（文件行自己的开合另用 `fileKey`）。 */
export const changesKey = (messageId: string): DisclosureKey => `changes:${messageId}`;

export const processKey = (messageId: string): DisclosureKey => `process:${messageId}`;
/** 分叉切点之上复制来的历史：整段一起收起或展开，默认收起。 */
export const FORK_HISTORY_KEY: DisclosureKey = "fork-history";
export const callKey = (toolCallId: string): DisclosureKey => `call:${toolCallId}`;
export const nextStepKey = (toolCallId: string): DisclosureKey => `next-step:${toolCallId}`;

type Overrides = Readonly<Record<string, boolean>>;

type DisclosureState = {
  /** sessionId → 该 Session 内的用户覆盖。 */
  sessions: Readonly<Record<number, Overrides>>;
  terminalPositions: Readonly<Record<number, Readonly<Record<string, number>>>>;
  setTerminalPosition: (sessionId: number, callId: string, line: number) => void;
  set: (sessionId: number, key: DisclosureKey, open: boolean) => void;
  /** 清掉某个键的覆盖，之后回到默认规则。 */
  reset: (sessionId: number, key: DisclosureKey) => void;
};

export const useDisclosureStore = create<DisclosureState>()((set) => ({
  sessions: {},
  terminalPositions: {},
  setTerminalPosition: (sessionId, callId, line) => set((state) => ({ terminalPositions: {
    ...state.terminalPositions, [sessionId]: { ...state.terminalPositions[sessionId], [callId]: line },
  } })),
  set: (sessionId, key, open) => {
    forgetDisclosureHeight(sessionId, key);
    set((state) => ({
    sessions: { ...state.sessions, [sessionId]: { ...state.sessions[sessionId], [key]: open } },
  }));
  },
  reset: (sessionId, key) => set((state) => {
    forgetDisclosureHeight(sessionId, key);
    const bucket = state.sessions[sessionId];
    if (!bucket || !(key in bucket)) return state;
    return { sessions: { ...state.sessions, [sessionId]: without(bucket, key) } };
  }),
}));

sessionRemoval.register("disclosure", (isGone) => {
  const state = useDisclosureStore.getState();
  const sessions = RemovalRegistry.partition(state.sessions, isGone);
  const terminalPositions = RemovalRegistry.partition(state.terminalPositions, isGone);
  const released = [...new Set([...sessions.released, ...terminalPositions.released])];
  if (released.length) useDisclosureStore.setState({ sessions: sessions.kept, terminalPositions: terminalPositions.kept });
  return released;
});

function without<T>(record: Readonly<Record<PropertyKey, T>>, key: PropertyKey): Record<PropertyKey, T> {
  const copy: Record<PropertyKey, T> = { ...record };
  delete copy[key];
  return copy;
}

/** 某个键的开合：有用户覆盖按覆盖，否则按调用方给的默认值。非 React 场景用。 */
export function resolveDisclosure(sessionId: number, key: DisclosureKey, defaultOpen: boolean): boolean {
  return useDisclosureStore.getState().sessions[sessionId]?.[key] ?? defaultOpen;
}

/** React 订阅版：只订阅这一个键，默认值变化（如阶段从运行中到结束）时无覆盖的键随之变化。 */
export function useDisclosure(sessionId: number, key: DisclosureKey, defaultOpen: boolean): [boolean, (open: boolean) => void] {
  const open = useDisclosureStore((state) => state.sessions[sessionId]?.[key] ?? defaultOpen);
  const setOpen = useDisclosureStore((state) => state.set);
  return [open, (next) => setOpen(sessionId, key, next)];
}
