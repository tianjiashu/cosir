import { useAuiState } from "@assistant-ui/react";

import { useOpenSession } from "@/components/links/use-open-session";
import { readRuntimeTransportState } from "@/lib/assistant/transport/transport-state-operations";
import { sessionDisplayTitle } from "@/lib/session-title/session-display-title";

/**
 * 会话的来源头部：按提议开出的写「由〈提议方〉开出」（可点，提议方已删除时由打开器提示）。它是 Session 元数据（快照
 * `lineage.startedBy`），不占消息位置、不进模型输入。复制了上下文的事实不在这里：复制来的历史在切点处有分隔行（`ForkBoundary`）。
 */
export function SessionOrigin() {
  const openSession = useOpenSession();
  const startedBy = useAuiState((state) => readRuntimeTransportState(state.thread.state)?.lineage.startedBy);
  if (!startedBy) return null;
  const title = sessionDisplayTitle(startedBy.title ?? "");
  return <div data-slot="session-origin" className="text-muted-foreground mx-auto w-full max-w-conversation px-6 py-2 text-xs">
    由「<button type="button" className="hover:text-foreground underline-offset-2 hover:underline"
      onClick={() => void openSession(startedBy.sessionId, title)}>{title}</button>」开出
  </div>;
}
