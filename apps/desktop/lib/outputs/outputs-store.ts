import type { TransportDeliverable } from "@/lib/assistant/contract";
import { createSessionMirror } from "@/lib/session-mirror/session-mirror";

/** 每个 Session 的产出清单：snapshot 顶层 `outputs` 的镜像（后端从完整历史投影交付与新建的文件，按 key 去重、最近在前）。 */
export const useOutputsStore = createSessionMirror<readonly TransportDeliverable[]>("outputs");

const NONE: readonly TransportDeliverable[] = [];

/** 某 Session 的产出清单；尚未收到 snapshot 时为空列表。 */
export function useSessionOutputs(sessionId: number | null): readonly TransportDeliverable[] {
  return useOutputsStore((state) => (sessionId === null ? null : state.sessions[sessionId]) ?? NONE);
}
