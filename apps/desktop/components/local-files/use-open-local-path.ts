import { useMemo } from "react";
import { useQueryClient } from "@tanstack/react-query";

import type { OpenFileOptions, OpenFileOutcome } from "@/components/workspace-references/use-open-workspace-path";
import { useDockActions } from "@/lib/dock/dock-actions-context";
import { LocalFolderDockTab } from "@/lib/dock/dock-tab";
import { useDockStore } from "@/lib/dock/dock-store";
import { localBrowserKey, useFileBrowserStore } from "@/lib/files/file-browser-store";
import { beginFileNavigation } from "@/lib/files/file-navigation";
import { LocalFileScope } from "@/lib/files/file-scope";
import { LocalPath } from "@/lib/files/local-path";
import { useReadingStateStore } from "@/lib/files/reading-state-store";
import { frontendLog } from "@/lib/logging/frontend-log";
import { notify } from "@/lib/notify";
import { localEntryQueryOptions } from "@/lib/query/query-options";
import { fileReadProblem } from "@/lib/workspace-files/read-problem";

/** 在本机文件夹标签里打开一个本机绝对路径（唯一写法，见 `LocalPath.text`）。 */
export type LocalPathOpener = (path: string, options?: OpenFileOptions) => Promise<OpenFileOutcome>;

/**
 * 打开工作区外本机路径的唯一入口（对话链接、交付记录、本机文档里的链接共用），与工作区的 `useOpenWorkspacePath` 对称。
 *
 * 先问后端它是什么：不存在就提示、不开标签（同工作区：链接可能写错或文件已删）；其他读取问题当文件打开，由阅读器
 * 展示真实错误。再决定放进哪个标签：本会话已有本机标签的根包含它时就在那里看（多个时取根最深的；包含按 `LocalPath`
 * 的平台口径，大小写不敏感的平台上 `c:/x` 与 `C:\x` 是同一个位置），路径改用那个根的写法再拼出，树里展开与选中才对得上；
 * 文件夹在树里展开、文件换成看它；否则新开一个标签，文件夹以它自己为根，文件以所在文件夹为根。
 *
 * 全程只认发起会话：挑可复用的标签读它的标签组，亮标签也落在它上面。等后端回答期间用户切到别的会话，本次导航
 * 作废（`superseded`），与新链接、换文件、面板变化同一条规则；否则会把发起会话的标签挂进别的会话的标签组。
 * 没有聚焦会话（没有右侧面板）时为 null。
 */
export function useOpenLocalPath(): LocalPathOpener | null {
  const dock = useDockActions();
  const queryClient = useQueryClient();
  return useMemo(() => {
    if (!dock) return null;
    const { sessionId, isFocused, showLocalFolder } = dock;
    return async (requested, options = {}) => {
      const target = LocalPath.of(requested);
      const navigation = beginFileNavigation(sessionId);
      const isCurrent = () => isFocused(sessionId) && navigation.isCurrent();
      try {
        let directory = false;
        try {
          directory = (await queryClient.fetchQuery(localEntryQueryOptions(target.text))).kind === "directory";
        } catch (error) {
          if (!isCurrent()) return "superseded";
          if (fileReadProblem(error) === "missing-file") {
            notify.info(`本机没有 ${target.native}`, { description: "可能已被删除、移动，或路径写错了。" });
            return "missing";
          }
        }
        if (!isCurrent()) return "superseded";
        // 以下到 `showLocalFolder` 是一个同步段：新建的浏览器在挂上标签前不会被停靠区对账释放，聚焦会话也不会变。
        const browsers = useFileBrowserStore.getState();
        const order = useDockStore.getState().bySession[sessionId]?.order ?? [];
        // 标签组里的本机标签一定有浏览状态（`file-browser-store` 按停靠区对账），根是建它时的本机绝对路径。
        const containing = order.filter(LocalFolderDockTab.isKey).map(LocalFolderDockTab.idOf)
          .map((id) => ({ id, root: LocalPath.of(browsers.byKey[localBrowserKey(id)].root) }))
          .filter((tab) => tab.root.contains(target))
          .sort((a, b) => b.root.depth - a.root.depth)[0];
        let tabId = containing?.id;
        if (tabId === undefined) {
          tabId = String(++localFolderTabs);
          browsers.create(localBrowserKey(tabId), (directory ? target : target.parent()).text);
        }
        const path = containing ? containing.root.join(target.relativeTo(containing.root)!).text : target.text;
        const key = localBrowserKey(tabId);
        if (directory) browsers.revealDirectory(key, path);
        else {
          browsers.open(key, path);
          const source = LocalFileScope.instance.source(path);
          const reading = useReadingStateStore.getState();
          if (options.lines) reading.position(source, { offset: 0, before: undefined, tail: false, reveal: options.lines });
          if (options.page !== undefined) reading.position(source, { revealPage: options.page });
        }
        showLocalFolder(tabId);
        void frontendLog("INFO", "local_path_opened", "打开本机路径", { data: { sessionId, path, directory, reused: containing !== undefined } });
        return "opened";
      } finally {
        navigation.release();
      }
    };
  }, [dock, queryClient]);
}

/** 本机文件夹标签的 id 序号：只是界面状态，不持久化。 */
let localFolderTabs = 0;
