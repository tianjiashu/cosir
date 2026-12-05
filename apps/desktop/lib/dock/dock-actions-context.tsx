import { createContext, useContext, useMemo, useRef, type ReactNode } from "react";

import { useBoardViewStore, type BoardFocus } from "@/lib/background-tasks/board-view-store";
import { commandRowKey } from "@/lib/background-tasks/board-items";
import { frontendLog } from "@/lib/logging/frontend-log";
import { BackgroundTasksDockTab, BrowserDockTab, LocalFolderDockTab, ProposalReviewDockTab, WorkspaceFilesDockTab } from "./dock-tab";
import { useDockStore } from "./dock-store";

/** 看板上能打开的一条：快照里的顶层条目与看板的行（`BoardRowModel`）都满足它。 */
type BoardTarget =
  | { kind: "session"; sessionId: number; label: string }
  | { kind: "command"; sessionId: number | null; toolCallId: string };

type DockActions = {
  /** 标签组所属的会话（提供这组动作时聚焦的对话 Session）。 */
  sessionId: number;
  /** 此刻聚焦的是不是 `sessionId`：异步入口 await 之后据此判断发起会话是否还在眼前。 */
  isFocused: (sessionId: number) => boolean;
  openWorkspaceFiles: () => void;
  /** 打开「后台任务」：给 `focus` 进子会话详情，给 `revealRowKey` 回到列表定位那一行，都不给回到列表。 */
  openBackgroundTasks: (input?: { focus?: BoardFocus; revealRowKey?: string }) => void;
  /**
   * 打开看板上的一条（时间线的行、侧栏卡的叶子共用）：会话进它的子会话详情，后台命令回到列表定位并展开。
   * 命令的 `sessionId` 是所属会话，顶层条目为 null（属于本会话）。
   */
  openBoardEntry: (target: BoardTarget) => void;
  openConfigurationProposal: (toolCallId: string) => void;
  /**
   * 亮出聚焦会话的一个本机文件夹标签（新的或已有的；该放哪个由 `useOpenLocalPath` 按发起会话的标签组决定，
   * 它先以 `isFocused` 确认发起会话仍聚焦、同一同步段里再调这里，所以落到的就是发起会话）。
   */
  showLocalFolder: (tabId: string) => void;
  /** 激活本会话标签条上的一个浏览器标签（调用方保证它显示在本会话页上）。 */
  revealBrowserTab: (tabId: string) => void;
};

const DockActionsContext = createContext<DockActions | null>(null);

/**
 * 把对话里的入口（工具卡片、侧栏摘要、链接）绑定到聚焦会话的停靠区，入口不用各自说是谁的标签组。
 * 没有聚焦会话时不提供动作，入口隐藏或禁用。
 */
export function DockActionsProvider({ sessionId, children }: { sessionId: number | null; children: ReactNode }) {
  // 动作在调用那一刻取聚焦会话：提示里的按钮（如「查找同名文件」）可能在用户切到别的会话之后才被点，
  // 那时要亮出的是眼前这个会话的面板，而不是发起时的会话。
  const latest = useRef(sessionId);
  latest.current = sessionId;
  const value = useMemo<DockActions | null>(() => {
    if (sessionId === null) return null;
    const dock = useDockStore.getState();
    const current = () => latest.current ?? sessionId;
    const openBackgroundTasks: DockActions["openBackgroundTasks"] = (input = {}) => {
      const owner = current();
      void frontendLog("INFO", "dock_background_tasks_opened", "打开后台任务标签", { data: { sessionId: owner, childSessionId: input.focus?.sessionId, revealRowKey: input.revealRowKey } });
      useBoardViewStore.getState().open(owner, input);
      dock.show(owner, BackgroundTasksDockTab.KEY);
    };
    return {
      sessionId,
      isFocused: (candidate) => latest.current === candidate,
      openWorkspaceFiles: () => dock.show(current(), WorkspaceFilesDockTab.KEY),
      openBackgroundTasks,
      openBoardEntry: (target) => openBackgroundTasks(target.kind === "session"
        ? { focus: { sessionId: target.sessionId, title: target.label } }
        : { revealRowKey: commandRowKey(target.sessionId ?? current(), target.toolCallId) }),
      openConfigurationProposal: (toolCallId) => {
        void frontendLog("INFO", "dock_proposal_review_opened", "打开配置提议审阅标签", { data: { sessionId: current(), toolCallId } });
        dock.show(current(), ProposalReviewDockTab.keyOf(toolCallId));
      },
      revealBrowserTab: (tabId) => dock.show(current(), BrowserDockTab.keyOf(tabId)),
      showLocalFolder: (tabId) => dock.show(current(), LocalFolderDockTab.keyOf(tabId)),
    };
  }, [sessionId]);
  return <DockActionsContext.Provider value={value}>{children}</DockActionsContext.Provider>;
}

export function useDockActions(): DockActions | null {
  return useContext(DockActionsContext);
}
