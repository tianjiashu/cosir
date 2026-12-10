import { hashKey, useQueries, type UseQueryOptions, type UseQueryResult } from "@tanstack/react-query";

import { useAddToConversation } from "@/components/add-to-conversation/add-to-conversation";
import type { FileInfo } from "@/lib/api/workspace-files";
import type { TransportDeliverable } from "@/lib/assistant/contract";
import { FileSource, WorkspaceFileScope } from "@/lib/files/file-scope";
import { presenceKeys, provesMissing, type PresenceState } from "@/lib/links/known-missing-target";
import { deliverableLocation, type LocalPathLink, type WorkspaceLink } from "@/lib/links/resolve-link";
import { fileInfoQueryOptions } from "@/lib/query/query-options";
import { fileReadProblem } from "@/lib/workspace-files/read-problem";

/** 交付物的现状：`info` 是现读的文件信息；`problem` 是读不到的原因（`gone` 已不存在、`denied` 无法访问、`unknown` 其他）。 */
export type DeliverableFileState = { info: FileInfo | null; problem: "gone" | "denied" | "unknown" | null };

/** 交付的一个文件：它是哪一个（右键菜单等按它认条目）与从哪读。 */
export type DeliveredFileRef = { location: WorkspaceLink | LocalPathLink; source: FileSource };

/** 一项交付物现读的结果；目录与网址没有 `file`，状态恒为未读。 */
export type DeliverableFileView = { file: DeliveredFileRef | null; state: DeliverableFileState };

const UNREAD: DeliverableFileState = { info: null, problem: null };

const UNAVAILABLE_REASON = { gone: "已不存在", denied: "无法访问" } as const;

/**
 * 交付物打不开的原因：已不存在、无法访问时置灰、不可点（不用警示色，文件被移走是正常事）；其他读取故障返回 null、
 * 仍可点，点开后由打开链路说明。展示交付物的界面（胶囊、图片方块与大图卡、侧栏「产出」）都按这一条判定，说法一致。
 */
export function unavailableReason(state: DeliverableFileState): string | null {
  return state.problem === "gone" || state.problem === "denied" ? UNAVAILABLE_REASON[state.problem] : null;
}

/**
 * 交付的文件是哪一个、从哪读：位置由 `deliverableLocation` 定（工作区内外只在那里判定），来源由 `FileSource.of` 定——
 * 工作区内读当前工作区，与文件浏览器共用缓存与监听；工作区外读本机来源。目录与网址不现读，为 null。
 * 工作区取当前会话所在的工作区（`AddToConversation`），与打开链路、产出监听（`useSessionOutputWatch`）同一来源。
 */
export function deliveredFileRef(deliverable: TransportDeliverable, workspace: WorkspaceFileScope | null): DeliveredFileRef | null {
  if (deliverable.type !== "file") return null;
  const location = deliverableLocation(deliverable, { workspaceRoot: workspace?.rootPath ?? null });
  const source = FileSource.of(location, workspace);
  return source && { location, source };
}

/**
 * 一项文件的现状：「不存在」按存在性规则以最新事实为准（`provesMissing`，含链接打开时留下的本机条目查询），其余看现读。
 * 现读本身先看错误：重拉失败时 react-query 保留上一次的 `data`，文件被删后若先看 `data` 会一直显示旧值（与 `FilePreview` 同序）。
 * 现读报「不存在」却已被更新的事实推翻（如链接刚打开成功）时按其他故障处理，等监听触发的重读收敛。
 */
function stateOf(own: UseQueryResult<FileInfo>, presence: ReadonlyArray<PresenceState>): DeliverableFileState {
  if (provesMissing([own, ...presence])) return { info: null, problem: "gone" };
  if (!own.error) return own.data ? { info: own.data, problem: null } : UNREAD;
  return { info: null, problem: fileReadProblem(own.error) === "denied" ? "denied" : "unknown" };
}

/** 不读的条目也要给 `useQueries` 一份选项；它总是 `enabled: false`，从不发请求。 */
const PLACEHOLDER_SOURCE = WorkspaceFileScope.of(0, "").source("");

/**
 * 一项要挂的查询：第一条是现读（`fileInfoQueryOptions`），其后是同一目标的其他存在性查询（停用观察者，只读不发请求，
 * 如本机路径的条目查询）。现读的键本身就是存在性键之一，不重复挂。
 */
function queriesFor(file: DeliveredFileRef | null, workspace: WorkspaceFileScope | null): UseQueryOptions[] {
  const own = fileInfoQueryOptions(file?.source ?? PLACEHOLDER_SOURCE);
  if (file === null) return [{ ...own, enabled: false } as UseQueryOptions];
  const ownHash = hashKey(own.queryKey);
  const others = presenceKeys(file.location, workspace).filter((key) => hashKey(key) !== ownHash);
  return [own as UseQueryOptions, ...others.map((queryKey) => ({ queryKey, enabled: false }))];
}

/**
 * 一组交付物各自的现读结果：文件信息（大小、是否存在、图片版本与宽高）与文件浏览器、本机标签共用 `fileInfoQueryOptions`
 * 的缓存，文件变化由来源的监听整体失效查询前缀后自动刷新（会话登记见 `useSessionOutputWatch`）；「已不存在」与链接共用
 * 一条存在性规则（`known-missing-target`），同一个文件在交付物与链接上说法一致。
 */
export function useDeliverableFiles(deliverables: readonly TransportDeliverable[]): DeliverableFileView[] {
  const workspace = useAddToConversation()?.fileScope ?? null;
  const files = deliverables.map((deliverable) => deliveredFileRef(deliverable, workspace));
  const groups = files.map((file) => queriesFor(file, workspace));
  const results = useQueries({ queries: groups.flat() });
  let offset = 0;
  return files.map((file, index) => {
    const own = results[offset] as UseQueryResult<FileInfo>;
    const presence = results.slice(offset + 1, offset + groups[index].length);
    offset += groups[index].length;
    return { file, state: file === null ? UNREAD : stateOf(own, presence) };
  });
}

/** 一项交付物的现读结果；规则同 `useDeliverableFiles`。 */
export function useDeliverableFile(deliverable: TransportDeliverable): DeliverableFileView {
  return useDeliverableFiles([deliverable])[0];
}
