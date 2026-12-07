import type { QueryClient, QueryKey, QueryState } from "@tanstack/react-query";

import type { WorkspaceFileScope } from "@/lib/files/file-scope";
import { LocalPath } from "@/lib/files/local-path";
import type { LinkTarget } from "@/lib/links/resolve-link";
import { queryKeys } from "@/lib/query/query-keys";
import { fileReadProblem } from "@/lib/workspace-files/read-problem";

/**
 * 「这个链接目标已确认不存在」的唯一规则：只读打开入口确认存在时留下的查询缓存（工作区文件信息、本机路径条目），
 * 不另记状态。链接来自模型输出、工具结果、终端与旧消息，路径可能写错或文件已被删；打开器点一次查出不存在后，
 * 各界面据此把它渲染成纯文本，与「解析不出目标」同一个下场。文件后来出现、缓存被别处重新读到时自然恢复可点。
 *
 * 只认「不存在」：无权限、工作区不可用、后端暂时不在都不算，那些点开后由阅读器展示真实错误。
 * 工作区目录不在此列：打开目录不先确认存在，缓存里没有这件事实。
 */

/**
 * 目标的存在性记在哪条查询上（与打开入口确认存在用的 `fileInfoQueryOptions` / `localEntryQueryOptions` 同键）；
 * 没有存在性可查的目标（网页、锚点、工作区目录、文件名查找）为 null。只给键：这里只读缓存、从不发请求。
 */
export function presenceKey(target: LinkTarget, scope: WorkspaceFileScope | null): QueryKey | null {
  if (target.kind === "workspace") return scope === null || target.directory ? null : queryKeys.fileInfo(scope, target.path);
  if (target.kind === "local-path") return queryKeys.localEntry(LocalPath.of(target.path).text);
  return null;
}

/**
 * 查询状态是否证明目标不存在。先看状态再看错误：重拉失败时 react-query 保留上一次的 `data`，
 * 成功重拉后 `error` 清空，所以只认当前状态为 error 且错误是「不存在」。
 */
export function provesMissing(state: Pick<QueryState, "status" | "error"> | undefined): boolean {
  return state?.status === "error" && fileReadProblem(state.error) === "missing-file";
}

/** 非 React 的识别层（终端链接）同步问一次；React 界面用 `useReachableTarget`，它还负责让这条缓存在显示期间不被回收。 */
export function isKnownMissing(client: QueryClient, target: LinkTarget, scope: WorkspaceFileScope | null): boolean {
  const key = presenceKey(target, scope);
  return key !== null && provesMissing(client.getQueryState(key));
}
