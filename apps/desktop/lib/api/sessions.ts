/** 按 `/sessions/{id}` 寻址的会话资源接口；结果经快照推回的会话命令在 `lib/assistant/session-commands.ts`。 */
import { postJson, requestJson, type RequestOptions } from "@/lib/http/client";

/** Wire values of backend SessionType; unknown session kinds are not a supported contract. */
export type SessionType = "user" | "user_fork" | "delegated";

export type WorkspaceSession = {
  session_id: number;
  workspace_id: number;
  title: string;
  session_type: SessionType;
  /** 侧栏树上挂在哪个会话下面：分叉挂在来源下、提议开出的挂在提议方下，其余为 null。与所有权（委派）无关。 */
  sidebar_parent_session_id: number | null;
  /**
   * 未开始的会话（用户会话且从未有过 Run）：它就是这个工作区的新会话页，进入时取或建，每个工作区至多一个。
   * 它不进侧栏目录（`useWorkspaceCatalog` 一处分出），首个 Run 建立后原地成为普通会话。
   */
  unstarted: boolean;
  created_at: string;
  updated_at: string;
};

export const getSession = (sessionId: number, options?: RequestOptions) => requestJson<WorkspaceSession>(`/sessions/${sessionId}`, options);
export type DeleteSessionOptions = {
  /** 连同侧栏树上挂在它下面的全部会话（分叉、提议开出的）一起删除；默认只删这一个，它们改挂到上一级。 */
  withChildren?: boolean;
};

/** 返回实际删除的全部 Session id（含委派子 Agent 与一并删除的子会话）。 */
export const deleteSession = (sessionId: number, options: DeleteSessionOptions = {}) => {
  const query = new URLSearchParams();
  if (options.withChildren) query.set("withChildren", "true");
  const search = query.size > 0 ? `?${query.toString()}` : "";
  return requestJson<{ session_id: number; deleted: boolean; deleted_session_ids: number[] }>(
    `/sessions/${sessionId}${search}`,
    { method: "DELETE" },
  );
};
/** 你看过了这个会话的结果：清掉侧栏的未读标记；新状态经 Session 推送到达。 */
export const markSessionRead = (sessionId: number) => postJson<Record<string, never>>(`/sessions/${sessionId}/read`, {});
/** 从这条回复往后分叉：新 Session 继承到它为止的对话。 */
export const forkSession = (sessionId: number, replyMessageId: string) => postJson<WorkspaceSession>(`/sessions/${sessionId}/fork`, { replyMessageId });
/**
 * 接受 Agent 的新会话提议（`start_session` 调用）：后端按提议建出会话并投递任务说明，返回新会话。幂等，重复接受
 * 返回同一个；提议已不可用时 409 `PROPOSAL_UNAVAILABLE`。
 */
export const startProposedSession = (sessionId: number, toolCallId: string) =>
  requestJson<WorkspaceSession>(`/sessions/${sessionId}/tool-calls/${encodeURIComponent(toolCallId)}/start-session`, { method: "POST" });
