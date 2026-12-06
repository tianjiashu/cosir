import { create } from "zustand";

import type { TransportDeliverable } from "@/lib/assistant/contract";
import { RemovalRegistry, sessionRemoval } from "@/lib/removal/removal-registry";

/**
 * 每个 Session 的产出清单：snapshot 顶层 `outputs` 的只读镜像（后端从完整历史投影交付与新建的文件，按 key 去重、最近在前）。
 * 侧栏「产出」卡在 Assistant runtime 之外读它，所以放在按 sessionId 分桶的全局 store，写入时机与后台看板相同：
 * Session 的 Assistant 会话每次提交 state 时写入，离开 Session 页时置回 null，删除后丢弃。不是事实源，前端不改条目。
 */
type OutputsStore = {
  sessions: Record<number, readonly TransportDeliverable[] | null>;
  sync: (sessionId: number, outputs: readonly TransportDeliverable[] | null) => void;
};

export const useOutputsStore = create<OutputsStore>()((set) => ({
  sessions: {},
  sync: (sessionId, outputs) => set((state) => {
    if (state.sessions[sessionId] === outputs) return state;
    if (outputs === null && !(sessionId in state.sessions)) return state;
    return { sessions: { ...state.sessions, [sessionId]: outputs } };
  }),
}));

sessionRemoval.register("outputs", (isGone) => {
  const { kept, released } = RemovalRegistry.partition(useOutputsStore.getState().sessions, isGone);
  if (released.length) useOutputsStore.setState({ sessions: kept });
  return released;
});

const NONE: readonly TransportDeliverable[] = [];

/** 某 Session 的产出清单；尚未收到 snapshot 时为空列表。 */
export function useSessionOutputs(sessionId: number | null): readonly TransportDeliverable[] {
  return useOutputsStore((state) => (sessionId === null ? null : state.sessions[sessionId]) ?? NONE);
}
