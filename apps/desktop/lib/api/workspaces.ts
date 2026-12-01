/** 按 `/workspaces` 寻址的工作区接口；返回会话的两个入口（目录、未开始的会话）也按寻址归这里，会话类型在 `sessions.ts`。 */
import { postJson, requestJson, type RequestOptions } from "@/lib/http/client";

import type { WorkspaceSession } from "@/lib/api/sessions";

export type Workspace = {
  workspace_id: number;
  name: string;
  root_path: string;
  created_at: string;
  updated_at: string;
};

export type CreateWorkspaceInput = { name: string; root_path: string };

export const getWorkspaces = (options?: RequestOptions) => requestJson<Workspace[]>("/workspaces", options);
export const createWorkspace = (input: CreateWorkspaceInput) => postJson<Workspace>("/workspaces", input);
export const getWorkspaceSessions = (workspaceId: number, options?: RequestOptions) => requestJson<WorkspaceSession[]>(`/workspaces/${workspaceId}/sessions`, options);
/** 取这个工作区未开始的会话，没有就建一个（幂等）；开终端、开浏览器标签、发首条消息前调用。 */
export const getOrCreateUnstartedSession = (workspaceId: number) => requestJson<WorkspaceSession>(`/workspaces/${workspaceId}/unstarted-session`, { method: "PUT" });
export const deleteWorkspace = (workspaceId: number) =>
  requestJson<{ workspace_id: number; deleted: boolean }>(`/workspaces/${workspaceId}`, { method: "DELETE" });
