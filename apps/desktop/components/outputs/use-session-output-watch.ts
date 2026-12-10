import { useSyncExternalStore } from "react";

import { deliveredFileRef } from "@/components/deliverables/use-deliverable-file";
import type { TransportDeliverable } from "@/lib/assistant/contract";
import type { TransportFrameStore } from "@/lib/assistant/transport/transport-frame-store";
import { useAddToConversation } from "@/components/add-to-conversation/add-to-conversation";
import { LocalFileScope, type WorkspaceFileScope } from "@/lib/files/file-scope";
import { useWatchedPaths } from "@/lib/files/file-watch-store";

/** 按来源分组的登记路径：当前工作区里的相对路径，与本机来源里的绝对路径。 */
type OutputWatch = { workspace: string[]; local: string[] };

const keys = new WeakMap<readonly TransportDeliverable[], { workspace: WorkspaceFileScope | null; key: string }>();

/**
 * 登记集合的键（产出文件按来源分组、各自排序去重后的 JSON）。取自 snapshot 顶层 `outputs`：它是完整历史的
 * 产出清单，包含全部交付，覆盖已加载消息里的交付卡，也覆盖侧栏「产出」里没加载进窗口的早期条目——两处现读的都必须被监听，
 * 否则文件变了、那份查询不会失效。每个文件归哪个来源由 `deliveredFileRef` 定，与现读同一条规则；目录与网址不现读，也不登记。
 *
 * 按清单数组（及当前工作区）缓存：流式增量每帧都换快照，清单不变时返回同一个字符串，`useSyncExternalStore` 就不触发重渲染，
 * 监听也不重新登记、不重连。
 */
export function outputWatchKey(outputs: readonly TransportDeliverable[], workspace: WorkspaceFileScope | null): string {
  const cached = keys.get(outputs);
  if (cached?.workspace === workspace) return cached.key;
  const workspacePaths = new Set<string>();
  const localPaths = new Set<string>();
  for (const output of outputs) {
    const file = deliveredFileRef(output, workspace);
    if (file) (file.source.scope === workspace ? workspacePaths : localPaths).add(file.source.path);
  }
  const key = JSON.stringify({ workspace: [...workspacePaths].sort(), local: [...localPaths].sort() } satisfies OutputWatch);
  keys.set(outputs, { workspace, key });
  return key;
}

/**
 * 会话订阅界面（主对话、看板的子会话只读线程）登记本会话产出文件的路径，工作区内登记到当前工作区、工作区外登记到本机来源。
 * 登记的是会话级集合，不按卡片登记：虚拟列表滚出即卸载，按卡片登记会让集合抖动、反复重连并整体失效文件查询。
 *
 * 工作区取引用桥的当前工作区，与交付物现读文件信息（`useDeliverableFile`）同一来源：监听的与读取的必须是
 * 同一个来源，否则文件变了，读的那份查询不会失效。
 */
export function useSessionOutputWatch(store: TransportFrameStore) {
  const workspace = useAddToConversation()?.fileScope ?? null;
  const key = useSyncExternalStore(store.subscribe, () => outputWatchKey(store.getSnapshot().state.outputs, workspace));
  const paths = JSON.parse(key) as OutputWatch;
  useWatchedPaths(workspace, paths.workspace);
  useWatchedPaths(LocalFileScope.instance, paths.local);
}
