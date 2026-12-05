import { useQueries, useQuery, type UseQueryResult } from "@tanstack/react-query";

import { useReferenceBridge } from "@/components/workspace-references/reference-bridge";
import type { FileInfo } from "@/lib/api/workspace-files";
import type { TransportDeliverable } from "@/lib/assistant/contract";
import { fileInfoQueryOptions } from "@/lib/query/query-options";
import { fileReadProblem } from "@/lib/workspace-files/read-problem";
import { WorkspaceFileScope } from "@/lib/files/file-scope";

/** 交付物的现状：`info` 是现读的文件信息；`problem` 是读不到的原因（`gone` 已不存在、`denied` 无法访问、`unknown` 其他）。 */
export type DeliverableFileState = { info: FileInfo | null; problem: "gone" | "denied" | "unknown" | null };

const UNREAD: DeliverableFileState = { info: null, problem: null };

const UNAVAILABLE_REASON = { gone: "已不存在", denied: "无法访问" } as const;

/**
 * 交付物打不开的原因：已不存在、无法访问时置灰、不可点（不用警示色，文件被移走是正常事）；其他读取故障返回 null、
 * 仍可点，点开后由打开链路说明。展示交付物的界面（胶囊、图片方块与大图卡、侧栏「产出」）都按这一条判定，说法一致。
 */
export function unavailableReason(state: DeliverableFileState): string | null {
  return state.problem === "gone" || state.problem === "denied" ? UNAVAILABLE_REASON[state.problem] : null;
}

/** 只有工作区内的文件现读；目录、网址与工作区外的条目沿用交付时的记录。 */
function readablePath(deliverable: TransportDeliverable): string | null {
  return deliverable.type === "file" ? deliverable.workspacePath : null;
}

/** 先看错误：重拉失败时 react-query 保留上一次的 `data`，文件被删后若先看 `data` 会一直显示旧值（与 `FilePreview` 同序）。 */
function stateOf(query: UseQueryResult<FileInfo>): DeliverableFileState {
  if (!query.error) return query.data ? { info: query.data, problem: null } : UNREAD;
  const problem = fileReadProblem(query.error);
  return { info: null, problem: problem === "missing-file" ? "gone" : problem === "denied" ? "denied" : "unknown" };
}

/**
 * 现读工作区内交付文件的信息（大小、是否存在、图片版本与宽高）：与文件浏览器共用 `fileInfoQueryOptions` 的缓存，
 * 文件变化由工作区监听整体失效 `queryKeys.files` 前缀后自动刷新（会话登记见 `useSessionDeliverableWatch`）。
 * 工作区取当前会话所在的工作区（`ReferenceBridge`）；没有工作区时不读。
 */
export function useDeliverableFile(deliverable: TransportDeliverable): DeliverableFileState {
  const scope = useReferenceBridge()?.fileScope ?? null;
  const path = readablePath(deliverable);
  const query = useQuery({ ...fileInfoQueryOptions((scope ?? PLACEHOLDER_SCOPE).source(path ?? "")), enabled: scope !== null && path !== null });
  return scope === null || path === null ? UNREAD : stateOf(query);
}

/** 一组交付物各自的现状（图片方块一行用）；规则与 `useDeliverableFile` 相同。 */
export function useDeliverableFiles(deliverables: readonly TransportDeliverable[]): { scope: WorkspaceFileScope | null; states: DeliverableFileState[] } {
  const scope = useReferenceBridge()?.fileScope ?? null;
  const queries = useQueries({
    queries: deliverables.map((deliverable) => {
      const path = readablePath(deliverable);
      return { ...fileInfoQueryOptions((scope ?? PLACEHOLDER_SCOPE).source(path ?? "")), enabled: scope !== null && path !== null };
    }),
  });
  return { scope, states: queries.map((query, index) => (scope === null || readablePath(deliverables[index]) === null ? UNREAD : stateOf(query))) };
}

/** 没有工作区或不读的条目也要给 `useQuery` 一份选项（hook 不能条件调用）；它总是 `enabled: false`，从不发请求。 */
const PLACEHOLDER_SCOPE = WorkspaceFileScope.of(0, "");
