import { FolderIcon, ListTodoIcon, SlidersHorizontalIcon, XIcon } from "lucide-react";
import { useLayoutEffect, useRef, useState, type ComponentType, type KeyboardEvent, type ReactNode } from "react";

import { BrowserTabIcon } from "@/components/browser/browser-tab-icon";
import { useProposalReviewTitle } from "@/components/configuration-proposal-review/proposal-review-surface";
import { tabLabel } from "@/lib/browser/browser-tab-label";
import { useBrowserTab } from "@/lib/browser/host-state-store";
import { closeUserTab } from "@/lib/browser/user-tab-commands";
import type { BackgroundTasksDockTab, BrowserDockTab, DockTab, LocalFolderDockTab, ProposalReviewDockTab, WorkspaceFilesDockTab } from "@/lib/dock/dock-tab";
import { useDockStore } from "@/lib/dock/dock-store";
import { frontendLog } from "@/lib/logging/frontend-log";
import { cn } from "@/lib/utils";
import { baseName } from "@/lib/files/file-name";
import { fileBrowser, localBrowserKey, useFileBrowserStore, workspaceBrowserKey } from "@/lib/files/file-browser-store";
import { WorkspaceFileIcon } from "@/components/workspace-files/file-icon";
import { LocalPath } from "@/lib/files/local-path";
import { DOCK_TAB_CLOSE_CLASS, dockTabClass } from "./dock-tokens";

/** 标签条的上下文：会话与它所属的工作区（文件标签读这个工作区的当前文件）。 */
type FaceProps<T extends DockTab> = { tab: T; sessionId: number; workspaceId: number | null; active: boolean };

/**
 * 停靠区的顶层标签条：一个会话的标签组，按显示顺序。激活项在视野里；标签过长时文字右端渐隐，关闭钮占标签末尾的
 * 固定位置、悬停或键盘聚焦时才出现，标签宽度不变；中键与 Delete 也能关闭。
 */
export function DockTabStrip({ sessionId, workspaceId, tabs, active }: { sessionId: number; workspaceId: number | null; tabs: readonly DockTab[]; active: DockTab | null }) {
  const listRef = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    if (active === null) return;
    listRef.current?.querySelector<HTMLElement>(`[data-dock-tab="${CSS.escape(active.key)}"]`)?.scrollIntoView({ block: "nearest", inline: "nearest" });
  }, [active]);
  return (
    // 横向滚动的容器会裁掉溢出的阴影：四周留 4px（-m-1 p-1 不改变布局），选中标签的浮起阴影才完整。
    <div ref={listRef} role="tablist" aria-label="右侧面板标签" className="-m-1 flex min-w-0 items-center gap-1 overflow-x-auto p-1 [scrollbar-width:none]">
      {tabs.map((tab) => {
        const Face = TAB_FACES[tab.kind] as ComponentType<FaceProps<DockTab>>;
        return <Face key={tab.key} tab={tab} sessionId={sessionId} workspaceId={workspaceId} active={tab.key === active?.key} />;
      })}
    </div>
  );
}

/** 每种标签怎么画；新增一种 `DockTab` 时这张表强制补齐。 */
const TAB_FACES: {
  "browser-tab": ComponentType<FaceProps<BrowserDockTab>>;
  "workspace-files": ComponentType<FaceProps<WorkspaceFilesDockTab>>;
  "local-folder": ComponentType<FaceProps<LocalFolderDockTab>>;
  "background-tasks": ComponentType<FaceProps<BackgroundTasksDockTab>>;
  "configuration-proposal": ComponentType<FaceProps<ProposalReviewDockTab>>;
} = {
  "browser-tab": BrowserTabFace,
  "workspace-files": WorkspaceFilesTabFace,
  "local-folder": LocalFolderTabFace,
  "background-tasks": BackgroundTasksTabFace,
  "configuration-proposal": ProposalReviewTabFace,
};

function BrowserTabFace({ tab, sessionId, active }: FaceProps<BrowserDockTab>) {
  const summary = useBrowserTab(tab.tabId);
  // 投影只列镜像里有的标签，所以这里只在关闭与重渲染的一瞬间为空。
  if (!summary) return null;
  const label = tabLabel(summary.title, summary.url);
  return (
    <DockTabButton tab={tab} sessionId={sessionId} active={active} label={label} icon={<BrowserTabIcon tab={summary} />}
      title={summary.createdBy === "agent" ? `${label} · Agent 打开` : label}
      onClose={() => {
        useDockStore.getState().close(sessionId, tab.key);
        void closeUserTab(tab.tabId);
      }} />
  );
}

/** 文件浏览器一次只看一个文件，标签就显示它；还没打开文件时是「文件」。 */
function WorkspaceFilesTabFace(props: FaceProps<WorkspaceFilesDockTab>) {
  const current = useFileBrowserStore((state) => props.workspaceId === null ? null : fileBrowser(state.byKey, workspaceBrowserKey(props.workspaceId)).current);
  if (current === null) return <DockTabButton {...props} label="文件" icon={<FolderIcon className="size-4 shrink-0" aria-hidden="true" />} />;
  return <DockTabButton {...props} label={baseName(current)} title={current} icon={<WorkspaceFileIcon name={baseName(current)} />} />;
}

/** 本机文件夹：同「文件」，显示正在看的文件，没看文件时是根文件夹。关掉只移除入口，浏览状态随停靠区对账释放（`file-browser-store`）。 */
function LocalFolderTabFace(props: FaceProps<LocalFolderDockTab>) {
  const { root, current } = useFileBrowserStore((state) => fileBrowser(state.byKey, localBrowserKey(props.tab.id)));
  if (current === null)
    return <DockTabButton {...props} label={LocalPath.of(root).name} title={root} icon={<FolderIcon className="size-4 shrink-0" aria-hidden="true" />} />;
  return <DockTabButton {...props} label={baseName(current)} title={current} icon={<WorkspaceFileIcon name={baseName(current)} />} />;
}

function BackgroundTasksTabFace(props: FaceProps<BackgroundTasksDockTab>) {
  return <DockTabButton {...props} label="后台任务" icon={<ListTodoIcon className="size-4 shrink-0" aria-hidden="true" />} />;
}

function ProposalReviewTabFace(props: FaceProps<ProposalReviewDockTab>) {
  const label = useProposalReviewTitle(props.sessionId, props.tab.toolCallId);
  return <DockTabButton {...props} label={label} icon={<SlidersHorizontalIcon className="size-4 shrink-0" aria-hidden="true" />} />;
}

function DockTabButton({ tab, sessionId, active, label, icon, title, onClose }: {
  tab: DockTab;
  sessionId: number;
  active: boolean;
  label: string;
  icon: ReactNode;
  title?: string;
  /** 默认只移除入口；浏览器标签另外请宿主关闭网页。 */
  onClose?: () => void;
}) {
  const textRef = useRef<HTMLSpanElement>(null);
  const [overflowing, setOverflowing] = useState(false);
  useLayoutEffect(() => {
    const text = textRef.current;
    if (text) setOverflowing(text.scrollWidth > text.clientWidth);
  }, [label]);
  const close = () => {
    void frontendLog("INFO", "dock_tab_closed", "关闭停靠区标签", { data: { sessionId, key: tab.key } });
    if (onClose) onClose();
    else useDockStore.getState().close(sessionId, tab.key);
  };
  const onKeyDown = (event: KeyboardEvent) => {
    if (event.key !== "Delete") return;
    event.preventDefault();
    close();
  };
  return (
    <div className={dockTabClass(active)} data-dock-tab={tab.key} data-state={active ? "active" : "inactive"} data-reveal-scope>
      <button
        type="button"
        role="tab"
        aria-selected={active}
        title={title ?? label}
        className="flex min-w-0 flex-1 items-center gap-2 self-stretch outline-none"
        onClick={() => useDockStore.getState().activate(sessionId, tab.key)}
        onAuxClick={(event) => {
          if (event.button === 1) close();
        }}
        onKeyDown={onKeyDown}
      >
        {icon}
        <span
          ref={textRef}
          className={cn("min-w-0 overflow-hidden whitespace-nowrap", overflowing && "[mask-image:linear-gradient(to_right,black_calc(100%-1.5rem),transparent)]")}
        >
          {label}
        </span>
      </button>
      <button
        type="button"
        aria-label={`关闭 ${label}`}
        title={`关闭 ${label}`}
        tabIndex={-1}
        data-reveal
        className={DOCK_TAB_CLOSE_CLASS}
        onClick={close}
      >
        <XIcon className="size-3.5" aria-hidden="true" />
      </button>
    </div>
  );
}
