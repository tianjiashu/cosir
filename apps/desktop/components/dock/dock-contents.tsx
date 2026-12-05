import { lazy, Suspense, useEffect, useState, type ReactNode } from "react";

import { BackgroundTasksBoard } from "@/components/background-tasks/background-tasks-board";
import { BrowserTabContent } from "@/components/browser/browser-tab-content";
import { ProposalReviewSurface } from "@/components/configuration-proposal-review/proposal-review-surface";
import { IsolatedRegion } from "@/components/render-isolation/isolated-region";
import type { Workspace } from "@/lib/api/workspaces";
import { DockContentVisibleProvider } from "@/lib/dock/dock-content-visibility";
import { BrowserDockTab, LocalFolderDockTab, ProposalReviewDockTab, WorkspaceFilesDockTab, type DockTab } from "@/lib/dock/dock-tab";
import { useDockStore } from "@/lib/dock/dock-store";
import { cn } from "@/lib/utils";

const EMPTY_SEEN: ReadonlySet<string> = new Set();

const WorkspaceFilesSurface = lazy(() => import("@/components/workspace-files/workspace-files-surface"));
const LocalFolderSurface = lazy(() => import("@/components/local-files/local-folder-surface"));

/**
 * 停靠区各标签的内容：切换标签、收起面板、去配置页都不重建，看不见的内容 `hidden` 并经可见性 context 停下
 * 看不见时没意义的工作（见 `lib/dock/dock-content-visibility.tsx`）。
 *
 * - 一块内容第一次被看到时才挂载（首帧就隐藏会量到 0 尺寸），之后常驻到标签关闭或离开它的归属。
 * - 文件按工作区挂一份：同一工作区的两个会话都开着「文件」时切换会话不重挂。
 * - 看板、提议与本机文件夹按会话挂载，换会话即卸载；回来时视图由 `board-view-store` 恢复。
 * - 浏览器只挂当前激活的那一个网页：网页状态都在宿主，原生画面同一时刻也只能摆一个。
 * - 每块内容各一层崩溃边界，一块崩溃不连带其他内容和外壳。
 */
export function DockContents({ sessionId, workspace, tabs, active, shown }: {
  sessionId: number;
  workspace: Workspace | undefined;
  tabs: readonly DockTab[];
  active: DockTab | null;
  /** 面板展开且在对话页。 */
  shown: boolean;
}) {
  // 每个会话各记一份「看过哪些标签」；文件按工作区共用，所以它的键带工作区。
  const [seenBySession, setSeenBySession] = useState<Readonly<Record<number, ReadonlySet<string>>>>({});
  const activeKey = active?.key ?? null;
  const visibleKey = shown ? activeKey : null;
  const seen = seenBySession[sessionId] ?? EMPTY_SEEN;
  useEffect(() => {
    if (visibleKey === null || seen.has(visibleKey)) return;
    setSeenBySession((current) => ({ ...current, [sessionId]: new Set(current[sessionId] ?? EMPTY_SEEN).add(visibleKey) }));
  }, [seen, sessionId, visibleKey]);

  return (
    <>
      {tabs.map((tab) => {
        if (tab instanceof BrowserDockTab || tab instanceof WorkspaceFilesDockTab) return null;
        if (!seen.has(tab.key) && visibleKey !== tab.key) return null;
        if (tab instanceof LocalFolderDockTab)
          return (
            <ContentSlot key={`${sessionId}:${tab.key}`} sessionId={sessionId} tabKey={tab.key} label="本机文件夹" visible={visibleKey === tab.key}>
              <Suspense fallback={null}>
                <LocalFolderSurface tabId={tab.id} />
              </Suspense>
            </ContentSlot>
          );
        if (!workspace) return null;
        const content = tab instanceof ProposalReviewDockTab
          ? <ProposalReviewSurface sessionId={sessionId} workspaceId={workspace.workspace_id} toolCallId={tab.toolCallId} />
          : <BackgroundTasksBoard sessionId={sessionId} workspaceId={workspace.workspace_id} />;
        return <ContentSlot key={`${sessionId}:${tab.key}`} sessionId={sessionId} tabKey={tab.key} label={tab.kind === "background-tasks" ? "后台任务" : "配置提议审阅"} visible={visibleKey === tab.key}>{content}</ContentSlot>;
      })}
      {workspace && tabs.some((tab) => tab instanceof WorkspaceFilesDockTab) && (seen.has(WorkspaceFilesDockTab.KEY) || visibleKey === WorkspaceFilesDockTab.KEY) && (
        <ContentSlot key={`workspace-files:${workspace.workspace_id}`} sessionId={sessionId} tabKey={WorkspaceFilesDockTab.KEY} label="文件" visible={visibleKey === WorkspaceFilesDockTab.KEY}>
          <Suspense fallback={null}>
            <WorkspaceFilesSurface workspace={workspace} />
          </Suspense>
        </ContentSlot>
      )}
      {active instanceof BrowserDockTab && (
        <ContentSlot key={active.key} sessionId={sessionId} tabKey={active.key} label="网页" visible={visibleKey === active.key}>
          <BrowserTabContent sessionId={sessionId} tabId={active.tabId} visible={visibleKey === active.key} />
        </ContentSlot>
      )}
    </>
  );
}

function ContentSlot({ sessionId, tabKey, label, visible, children }: { sessionId: number; tabKey: string; label: string; visible: boolean; children: ReactNode }) {
  return (
    // 不用 display:none：它会把里面滚动容器的 scrollTop 清零（看板列表、子会话详情），切回来就回到顶部。
    // visibility 隐藏保留布局与滚动，inert 让看不见的内容不能聚焦、不进无障碍树。visibility 会被 `transition-all`
    // 过渡（按钮等都带）：隐藏的同时关掉里面的过渡，否则切走标签后旧内容的按钮还会叠在新内容上闪一下。
    <div data-dock-content={tabKey} inert={!visible} aria-hidden={!visible || undefined} className={cn("absolute inset-0 flex min-h-0 flex-col", !visible && "invisible pointer-events-none [&_*]:transition-none")}>
      <DockContentVisibleProvider value={visible}>
        <IsolatedRegion
          region="dock-content"
          label={label}
          resetKey={tabKey}
          fallbackClassName="flex h-full items-center justify-center p-6"
          escape={{ label: "关闭这个标签", onClick: (reset) => { reset(); useDockStore.getState().close(sessionId, tabKey); } }}
        >
          {children}
        </IsolatedRegion>
      </DockContentVisibleProvider>
    </div>
  );
}

