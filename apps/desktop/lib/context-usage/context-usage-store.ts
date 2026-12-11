import type { TransportContextUsage } from "@/lib/assistant/contract";
import { createSessionMirror } from "@/lib/session-mirror/session-mirror";

/** 每个 Session 的上下文占用：snapshot 顶层 `contextUsage` 的镜像，每个模型步提交后由后端更新。 */
export const useContextUsageStore = createSessionMirror<TransportContextUsage>("context-usage");

/** 某 Session 的上下文占用；尚未收到 snapshot，或还没有一次报告了用量的响应时为 null。 */
export function useSessionContextUsage(sessionId: number | null): TransportContextUsage | null {
  return useContextUsageStore((state) => (sessionId === null ? null : state.sessions[sessionId]) ?? null);
}
