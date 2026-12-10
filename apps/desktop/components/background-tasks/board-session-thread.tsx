import { AssistantRuntimeProvider } from "@assistant-ui/react";
import { useState, type ReactNode } from "react";
import { ReadonlyThread } from "@/components/conversation/thread/readonly-thread.aui";
import { TransportStatus } from "@/components/conversation-runtime/transport-status";
import { Alert } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { LoadingState } from "@/components/ui/state-panel";
import { useSessionAssistantTransportRuntime } from "@/lib/assistant/transport/use-session-assistant-transport-runtime";
import type { SessionTransportConnection } from "@/lib/assistant/transport/session-transport-connection";
import type { TransportFrameStore } from "@/lib/assistant/transport/transport-frame-store";
import { useSessionOutputWatch } from "@/components/outputs/use-session-output-watch";
import { useSessionTransportConnection } from "@/lib/assistant/transport/use-session-transport-connection";
import { newTraceId } from "@/lib/logging/trace-id";
import { TransportHistoryContext } from "@/lib/assistant/transport/transport-history-context";

/** 只读 runtime：连接已收到首帧，store 一定存在；不挂发送入口。 */
function BoardSessionTransport({ sessionId, sessionName, workspaceId, connection, store }: {
  sessionId: number;
  sessionName: string;
  workspaceId: number;
  connection: SessionTransportConnection;
  store: TransportFrameStore;
}) {
  const { runtime, loadEarlierHistory } = useSessionAssistantTransportRuntime(connection, store, { readonly: true });
  useSessionOutputWatch(store);
  return (
    <AssistantRuntimeProvider runtime={runtime}>
      <TransportHistoryContext.Provider value={loadEarlierHistory}>
        <ReadonlyThread sessionId={sessionId} sessionName={sessionName} workspaceId={workspaceId} />
      </TransportHistoryContext.Provider>
    </AssistantRuntimeProvider>
  );
}

/**
 * 看板里只读查看一个会话：与主对话共用同一种连接（`SessionTransportConnection`）——首帧即初始状态，断流有限重连，
 * 后端恢复或换代时原地重开订阅，Session 已不存在时说明并可返回。不取消业务 Run。
 *
 * `header`：调用方的头部，各种连接状态下都在最上面。
 *
 * `sessionName` 是头部显示的那个名字，从这里摘录时作为出处。
 *
 * `workspaceId` 是看板所属会话的工作区：委派会话沿用派生方的工作区，所以它就是被查看会话附件（用户图片、工具截图）
 * 所在的工作区。
 */
export function BoardSessionThread({ sessionId, sessionName, workspaceId, header, onLeave }: {
  sessionId: number;
  sessionName: string;
  workspaceId: number;
  header: ReactNode;
  onLeave: () => void;
}) {
  const [traceId] = useState(() => newTraceId());
  const { connection, status, issue } = useSessionTransportConnection({ sessionId, traceId, surface: "background-tasks" });
  if (status.kind === "missing") return (
    <div className="flex h-full min-h-0 flex-col">
      {header}
      <Alert tone="warning" className="m-4" title="子 Agent 会话已不存在" action={(
        <Button type="button" variant="ghost" size="sm" onClick={onLeave}>返回后台任务</Button>
      )} />
    </div>
  );
  return (
    <div className="flex h-full min-h-0 flex-col">
      {header}
      <TransportStatus issue={issue} onRetry={connection.resync} />
      <div className="min-h-0 flex-1">
        {status.kind === "ready"
          ? <BoardSessionTransport sessionId={sessionId} sessionName={sessionName} workspaceId={workspaceId} connection={connection} store={status.store} />
          : <LoadingState label="正在同步子 Agent…" className="h-full" />}
      </div>
    </div>
  );
}

