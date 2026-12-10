import { AgentActivityBar } from "@/components/browser/agent-activity-bar";
import { BrowserView } from "@/components/browser/browser-view";
import { BrowserDialogBanner } from "@/components/browser/dialog-banner";
import { DownloadBar } from "@/components/browser/download-bar";
import { EmptyState } from "@/components/ui/state-panel";
import { useBrowserTab, useDisplayedBrowserDownloads } from "@/lib/browser/host-state-store";
import { desktopHost } from "@/lib/desktop-host";
import { useSessionExecutionStatus } from "@/lib/session-status/session-status-store";

/**
 * 停靠区里一个网页标签的内容：工具行、待答弹窗的提示条、未确认结束的操作提示、Agent 操作提示条、画面（三条提示
 * 夹在 `BrowserView` 的工具行与画面之间），底部是这个会话页的最近下载。外框、标签条、关闭与铺满都归停靠区，这里
 * 只渲染一个网页。
 *
 * `sessionId` 是显示会话（标签组所属的会话），只用于下载条：下载按触发标签的 `displaySessionId` 聚合，弹出页下载后
 * 常自己关掉，所以下载与当前看哪个网页无关。「Agent 在运行」读网页所属 Session 的执行状态：子 Agent 的网页显示在
 * 父会话页上，操作它的是子 Agent。网页已关闭（镜像推送先于停靠区移除标签的那一刻）时什么也不画。
 *
 * `visible` 由停靠区推导（面板展开、这是激活标签、在对话页），原样交给 `BrowserView` 决定原生画面摆不摆上来。
 */
export function BrowserTabContent({ sessionId, tabId, visible }: { sessionId: number; tabId: string; visible: boolean }) {
  const tab = useBrowserTab(tabId);
  const downloads = useDisplayedBrowserDownloads(sessionId);
  const agentRunning = useSessionExecutionStatus(tab?.sessionId) === "running";
  const host = desktopHost;

  if (!host) return <EmptyState className="m-4" title="内置浏览器只在桌面应用中可用" />;
  return (
    <div className="flex h-full min-h-0 flex-col">
      {tab && (
        <BrowserView key={tab.tabId} host={host} tabId={tab.tabId} url={tab.url} title={tab.title} loading={tab.loading} crashed={tab.crashed} visible={visible}>
          {tab.dialog && <BrowserDialogBanner key={tab.dialog.id} host={host} tabId={tab.tabId} dialog={tab.dialog} />}
          {tab.operation === "unknown" && <p role="status" className="px-3 py-2 text-sm text-warning">页面操作尚未确认结束，暂不能继续自动操作。请先检查页面，必要时关闭重开；不要重复提交。</p>}
          {!tab.dialog && tab.operation !== "unknown" && (agentRunning || tab.agentBusy) && <AgentActivityBar busy={tab.agentBusy} />}
        </BrowserView>
      )}
      {downloads.length > 0 && <DownloadBar key={sessionId} downloads={downloads} />}
    </div>
  );
}
