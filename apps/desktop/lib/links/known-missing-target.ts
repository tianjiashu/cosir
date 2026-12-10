import type { QueryClient, QueryKey, QueryState } from "@tanstack/react-query";

import { LocalFileScope, type WorkspaceFileScope } from "@/lib/files/file-scope";
import { LocalPath } from "@/lib/files/local-path";
import type { LinkTarget } from "@/lib/links/resolve-link";
import { queryKeys } from "@/lib/query/query-keys";
import { fileReadProblem } from "@/lib/workspace-files/read-problem";

/**
 * 「这个目标已确认不存在」的唯一规则：只读打开入口与交付物现读留下的查询缓存（工作区文件信息、本机路径条目与文件信息），
 * 不另记状态。链接来自模型输出、工具结果、终端与旧消息，路径可能写错或文件已被删；打开器点一次查出不存在后，
 * 各界面据此把它渲染成纯文本，与「解析不出目标」同一个下场。文件后来出现、缓存被别处重新读到时自然恢复可点。
 *
 * 只认「不存在」：无权限、工作区不可用、后端暂时不在都不算，那些点开后由阅读器展示真实错误。
 * 工作区目录不在此列：打开目录不先确认存在，缓存里没有这件事实。
 */

/** 存在性判定读的查询状态：当前状态、错误与两种更新时刻（取最新的那条事实）。 */
export type PresenceState = Pick<QueryState, "status" | "error" | "dataUpdatedAt" | "errorUpdatedAt">;

/**
 * 目标的存在性记在哪些查询上（与读取或打开它的入口同键）；没有存在性可查的目标（网页、锚点、工作区目录、文件名查找）
 * 为空。只给键：这里只读缓存、从不发请求。
 *
 * 工作区文件只有一条：打开入口与交付物现读都用 `fileInfoQueryOptions`。本机路径有两条：链接的打开入口不知道它是文件
 * 还是文件夹，先问 `localEntryQueryOptions`；交付的文件已知是文件，现读 `fileInfoQueryOptions`（本机来源）。两条都算，
 * 同一个本机文件经链接或交付物任一处确认不存在，另一处也随之置灰。
 */
export function presenceKeys(target: LinkTarget, scope: WorkspaceFileScope | null): QueryKey[] {
  if (target.kind === "workspace") return scope === null || target.directory ? [] : [queryKeys.fileInfo(scope, target.path)];
  if (target.kind === "local-path") {
    const path = LocalPath.of(target.path).text;
    return [queryKeys.localEntry(path), queryKeys.fileInfo(LocalFileScope.instance, path)];
  }
  return [];
}

/**
 * 这些查询状态是否证明目标不存在：只看其中最近更新的那条（数据或错误的更新时刻取较晚者），它当前为 error 且错误是
 * 「不存在」才算。多条键时以最新事实为准：一条旧的「不存在」不压过后来另一条读到的文件。
 * 单条内先看状态再看错误：重拉失败时 react-query 保留上一次的 `data`，成功重拉后 `error` 清空。
 */
export function provesMissing(states: ReadonlyArray<PresenceState | undefined>): boolean {
  let latest: PresenceState | undefined;
  let latestAt = -1;
  for (const state of states) {
    const at = state ? Math.max(state.dataUpdatedAt, state.errorUpdatedAt) : -1;
    if (state && at > latestAt) {
      latest = state;
      latestAt = at;
    }
  }
  return latest?.status === "error" && fileReadProblem(latest.error) === "missing-file";
}

/** 非 React 的识别层（终端链接）同步问一次；React 界面用 `useReachableTarget`，它还负责让这些缓存在显示期间不被回收。 */
export function isKnownMissing(client: QueryClient, target: LinkTarget, scope: WorkspaceFileScope | null): boolean {
  return provesMissing(presenceKeys(target, scope).map((key) => client.getQueryState(key)));
}
