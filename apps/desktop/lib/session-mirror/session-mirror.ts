import { create, type StoreApi, type UseBoundStore } from "zustand";

import { RemovalRegistry, sessionRemoval } from "@/lib/removal/removal-registry";

type SessionMirrorStore<T> = {
  sessions: Record<number, T | null>;
  sync: (sessionId: number, value: T | null) => void;
};

/**
 * 每个 Session 一份的 snapshot 字段只读镜像：侧栏、页头在 Assistant runtime 之外读快照，所以放在按 sessionId 分桶的
 * 全局 store。会话的 Assistant 每次提交 state 时写入，离开会话页时置回 null（回来时不按过期内容渲染），会话删除后
 * 整桶丢弃；置回 null 不新建键，否则已释放的会话会因为随后卸载的会话页留下一个空键。
 *
 * 不是事实源，前端不改内容。只收原样镜像一个字段的情形：要从快照里另外归集或比较的（后台任务、配置提议）有自己的 store。
 */
export function createSessionMirror<T>(owner: string): UseBoundStore<StoreApi<SessionMirrorStore<T>>> {
  const useStore = create<SessionMirrorStore<T>>()((set) => ({
    sessions: {},
    sync: (sessionId, value) => set((state) => {
      if (state.sessions[sessionId] === value) return state;
      if (value === null && !(sessionId in state.sessions)) return state;
      return { sessions: { ...state.sessions, [sessionId]: value } };
    }),
  }));
  sessionRemoval.register(owner, (isGone) => {
    const { kept, released } = RemovalRegistry.partition(useStore.getState().sessions, isGone);
    if (released.length) useStore.setState({ sessions: kept });
    return released;
  });
  return useStore;
}
